import * as https from 'https';
import { ClientRequest, IncomingHttpHeaders } from 'http';
import { Socket } from 'net';
import { TLSSocket } from 'tls';
import { VigiError } from './vigi-error';
import { buildLoginRequest, VigiEncryptInfo } from './vigi-auth';
import {
    VigiParkConfig,
    VigiPresetList,
    VigiPtzStatus,
    VigiRequestOptions,
    formatFloat,
    incompletePresetList,
    isPresetListPayload,
    parsePresets,
} from './vigi-types';

export interface VigiHttpOptions {
    host: string;
    port?: number;
    username?: string;
    password: string;
    channel?: number;
    connectTimeoutMs?: number;
    readTimeoutMs?: number;
    writeTimeoutMs?: number;
    requestRetries?: number;
    retryDelayMs?: number;
}

export interface VigiRawResponse {
    status: number;
    headers: IncomingHttpHeaders;
    text: string;
    json?: any;
}

export interface VigiPtzConfigResponse {
    capability?: unknown;
    basic_config?: unknown;
    park_config?: unknown;
}

export interface VigiAbsoluteMove {
    pan: number;
    tilt: number;
    zoom: number;
    speedPan: number;
    speedTilt: number;
    speedZoom: number;
}

export interface VigiRelativeMove {
    pan: number;
    tilt: number;
    zoom: number;
    speedPan: number;
    speedTilt: number;
    speedZoom: number;
}

export interface VigiContinuousMove {
    pan: number;
    tilt: number;
    zoom: number;
    timeout: number;
}

export interface VigiHomeMove {
    /** Schema range is 1…64; left undefined when the camera has no such axis. */
    speedPan?: number;
    speedTilt?: number;
    speedZoom?: number;
}

type RetryMode = 'read' | 'idempotent' | 'unsafe';

const defaultConnectTimeoutMs = 15_000;
const defaultReadTimeoutMs = 20_000;
const defaultWriteTimeoutMs = 10_000;
const defaultRequestRetries = 3;
const defaultRetryDelayMs = 250;
const maxResponseBytes = 4 * 1024 * 1024;

function boundedNumber(value: unknown, fallback: number, minimum: number, maximum: number): number {
    const parsed = Number(value);
    if (!Number.isFinite(parsed))
        return fallback;
    return Math.max(minimum, Math.min(maximum, parsed));
}

function jsonObject(value: unknown): Record<string, any> | undefined {
    if (!value || typeof value !== 'object' || Array.isArray(value))
        return undefined;
    return value as Record<string, any>;
}

export class VigiHttpApi {
    readonly host: string;
    readonly port: number;
    readonly username: string;
    readonly channel: number;
    readonly connectTimeoutMs: number;
    readonly readTimeoutMs: number;
    readonly writeTimeoutMs: number;
    readonly requestRetries: number;
    readonly retryDelayMs: number;

    private readonly password: string;
    private readonly agent: https.Agent;
    private readonly closeAbort = new AbortController();
    private readonly requests = new Set<ClientRequest>();
    private stok?: string;
    private loginPromise?: Promise<void>;
    private rejectedLogin?: VigiError;
    private closed = false;

    constructor(options: VigiHttpOptions) {
        if (!options.host)
            throw new VigiError('VIGI host is required.', 'config');
        if (!options.password)
            throw new VigiError('VIGI admin password is required.', 'config');

        this.host = options.host;
        const port = options.port ?? 443;
        if (!Number.isInteger(port) || port < 1 || port > 65535)
            throw new VigiError('The VIGI HTTPS port must be an integer between 1 and 65535.', 'config');
        this.port = port;
        this.username = options.username || 'admin';
        this.password = options.password;
        const channel = options.channel ?? 0;
        if (!Number.isInteger(channel) || channel < 0 || channel > 256)
            throw new VigiError('The VIGI channel must be between 0 and 256.', 'config');
        this.channel = channel;
        this.connectTimeoutMs = Math.round(boundedNumber(options.connectTimeoutMs, defaultConnectTimeoutMs, 1_000, 60_000));
        this.readTimeoutMs = Math.round(boundedNumber(options.readTimeoutMs, defaultReadTimeoutMs, 1_000, 60_000));
        this.writeTimeoutMs = Math.round(boundedNumber(options.writeTimeoutMs, defaultWriteTimeoutMs, 1_000, 60_000));
        this.requestRetries = Math.round(boundedNumber(options.requestRetries, defaultRequestRetries, 0, 5));
        this.retryDelayMs = Math.round(boundedNumber(options.retryDelayMs, defaultRetryDelayMs, 0, 5_000));

        this.agent = new https.Agent({
            keepAlive: true,
            maxSockets: 4,
            rejectUnauthorized: false,
        });
    }

    private requestRaw(path: string, body: unknown, retryTimeouts = true, guard?: () => void): Promise<VigiRawResponse> {
        if (this.closed)
            return Promise.reject(new VigiError('The VIGI connection is closed.', 'config'));

        const payload = Buffer.from(JSON.stringify(body));
        return new Promise<VigiRawResponse>((resolve, reject) => {
            guard?.();
            let settled = false;
            let responseStarted = false;
            let bodyFlushed = false;
            let connectTimer: NodeJS.Timeout | undefined;
            let writeTimer: NodeJS.Timeout | undefined;
            let readTimer: NodeJS.Timeout | undefined;
            let req: ClientRequest;

            const cleanup = () => {
                if (connectTimer)
                    clearTimeout(connectTimer);
                if (writeTimer)
                    clearTimeout(writeTimer);
                if (readTimer)
                    clearTimeout(readTimer);
                connectTimer = undefined;
                writeTimer = undefined;
                readTimer = undefined;
            };

            const fail = (error: unknown) => {
                if (settled)
                    return;
                settled = true;
                cleanup();
                this.requests.delete(req);
                req?.destroy();
                reject(this.closed ? new VigiError('The VIGI connection is closed.', 'config') : error);
            };

            req = https.request({
                host: this.host,
                port: this.port,
                method: 'POST',
                path,
                agent: this.agent,
                rejectUnauthorized: false,
                headers: {
                    'Content-Type': 'application/json; charset=UTF-8',
                    'Accept': 'application/json',
                    'Content-Length': payload.length.toString(),
                    'Connection': 'keep-alive',
                    'User-Agent': 'scrypted-tplink-ptz/0.0.1',
                },
            }, response => {
                if (settled) {
                    response.destroy();
                    return;
                }
                responseStarted = true;
                cleanup();
                readTimer = setTimeout(() => {
                    fail(new VigiError(
                        `The camera did not finish responding within ${this.readTimeoutMs} ms (${this.host}:${this.port}).`,
                        'transport',
                        { retryable: false, sent: true },
                    ));
                }, this.readTimeoutMs);
                readTimer.unref?.();

                const chunks: Buffer[] = [];
                let size = 0;
                response.on('data', (chunk: Buffer) => {
                    if (settled)
                        return;
                    size += chunk.length;
                    if (size > maxResponseBytes) {
                        fail(new VigiError('The camera response was unexpectedly large.', 'protocol', { retryable: false, sent: true }));
                        return;
                    }
                    chunks.push(chunk);
                });
                response.on('end', () => {
                    if (settled)
                        return;
                    settled = true;
                    cleanup();
                    this.requests.delete(req);
                    const text = Buffer.concat(chunks).toString('utf8');
                    let json: any;
                    try {
                        json = JSON.parse(text);
                    }
                    catch {
                        // Some cameras return HTML for unknown paths or non-VIGI devices.
                    }
                    resolve({
                        status: response.statusCode || 0,
                        headers: response.headers,
                        text,
                        json,
                    });
                });
                response.on('error', (error: Error) => {
                    fail(new VigiError(
                        `The camera response failed: ${error instanceof Error ? error.message : String(error)}.`,
                        'transport',
                        { retryable: false, sent: true },
                    ));
                });
            });
            this.requests.add(req);

            connectTimer = setTimeout(() => {
                fail(new VigiError(
                    `Could not connect to ${this.host}:${this.port} within ${this.connectTimeoutMs} ms.`,
                    'transport',
                    { sent: false },
                ));
            }, this.connectTimeoutMs);
            connectTimer.unref?.();

            const startWriteTimer = () => {
                if (writeTimer || bodyFlushed || settled)
                    return;
                writeTimer = setTimeout(() => {
                    fail(new VigiError(
                        `Sending the request to ${this.host}:${this.port} timed out after ${this.writeTimeoutMs} ms.`,
                        'transport',
                        { retryable: retryTimeouts, sent: bodyFlushed },
                    ));
                }, this.writeTimeoutMs);
                writeTimer.unref?.();
            };

            req.on('socket', (socket: Socket) => {
                socket.setNoDelay?.(true);
                const startAfterHandshake = () => {
                    if (settled)
                        return;
                    try {
                        // Do not buffer the body before a socket/TLS session is
                        // ready: authorization can change while either waits.
                        guard?.();
                    }
                    catch (error) {
                        fail(error);
                        return;
                    }
                    if (connectTimer)
                        clearTimeout(connectTimer);
                    connectTimer = undefined;
                    // The connect budget covers TCP and TLS. Arm the read
                    // timeout only after the handshake so a short read timeout
                    // cannot abort a slow handshake, while still covering the
                    // wait for response headers on fresh and reused sockets.
                    req.setTimeout(this.readTimeoutMs, () => {
                        fail(new VigiError(
                            `The camera stopped responding (${this.host}:${this.port}).`,
                            'transport',
                            { retryable: retryTimeouts && !responseStarted, sent: bodyFlushed || responseStarted },
                        ));
                    });
                    startWriteTimer();
                    req.write(payload, () => {
                        bodyFlushed = true;
                        if (writeTimer)
                            clearTimeout(writeTimer);
                        writeTimer = undefined;
                    });
                    req.end();
                };
                if (!socket.connecting) {
                    // A reused keep-alive socket is already connected and its
                    // TLS session is established; no handshake timer applies.
                    startAfterHandshake();
                    return;
                }
                if (socket instanceof TLSSocket) {
                    // TCP `connect` fires before the TLS handshake. The connect
                    // budget covers the handshake too, so the write timer must
                    // only start at `secureConnect`.
                    socket.once('secureConnect', startAfterHandshake);
                    return;
                }
                socket.once('connect', startAfterHandshake);
            });

            req.on('error', (error: Error) => {
                if (this.closed) {
                    fail(new VigiError('The VIGI connection is closed.', 'config'));
                    return;
                }
                fail(new VigiError(
                    `Unable to reach ${this.host}:${this.port}: ${error instanceof Error ? error.message : String(error)}.`,
                    'transport',
                    { retryable: !responseStarted, sent: bodyFlushed || responseStarted },
                ));
            });
        });
    }

    private delayWithClose(milliseconds: number): Promise<void> {
        if (this.closed)
            return Promise.reject(new VigiError('The VIGI connection is closed.', 'config'));
        if (milliseconds <= 0)
            return Promise.resolve();
        return new Promise<void>((resolve, reject) => {
            let timer: NodeJS.Timeout;
            const onAbort = () => {
                clearTimeout(timer);
                reject(new VigiError('The VIGI connection is closed.', 'config'));
            };
            timer = setTimeout(() => {
                this.closeAbort.signal.removeEventListener('abort', onAbort);
                resolve();
            }, milliseconds);
            this.closeAbort.signal.addEventListener('abort', onAbort, { once: true });
        });
    }

    private async requestWithRetry(
        path: string,
        body: unknown,
        retryTimeouts = true,
        retryMode: RetryMode = 'read',
        guard?: () => void,
    ): Promise<VigiRawResponse> {
        let lastError: unknown;
        for (let attempt = 0; attempt <= this.requestRetries; attempt++) {
            try {
                guard?.();
                return await this.requestRaw(path, body, retryTimeouts, guard);
            }
            catch (error) {
                lastError = error;
                if (!(error instanceof VigiError)
                    || error.kind !== 'transport'
                    || error.retryable === false
                    || attempt === this.requestRetries)
                    throw error;

                // A read can be repeated safely. An idempotent command can be
                // repeated even if the camera received it. A non-idempotent
                // command must only be retried when the body never left the
                // process; otherwise a lost response would duplicate movement,
                // preset writes, tour actions or calibration.
                const sent = error.sent === true;
                if (sent && retryMode === 'unsafe')
                    throw error;

                const backoff = Math.min(2_000, this.retryDelayMs * (2 ** attempt));
                await this.delayWithClose(backoff);
            }
        }
        throw lastError;
    }

    private async getEncryptInfo(): Promise<VigiEncryptInfo> {
        let lastError: unknown;
        for (const path of ['/stok=/ds', '/']) {
            try {
                const response = await this.requestWithRetry(path, {
                    method: 'get',
                    user_management: { get_encrypt_info: {} },
                }, false, 'unsafe');
                if (response.status === 404)
                    continue;
                const json = jsonObject(response.json);
                if (!json)
                    continue;

                const data = jsonObject(json.data)
                    || jsonObject(json.user_management)
                    || json;
                if (data && (data.encrypt_type || data.nonce || data.key))
                    return data as VigiEncryptInfo;

                if (json.error_code !== undefined && Number(json.error_code) !== 0) {
                    throw new VigiError(
                        `The camera rejected the login-information query (error_code ${json.error_code}).`,
                        'config',
                    );
                }
            }
            catch (error) {
                lastError = error;
                // A transport/config/auth failure is not path-specific. Trying
                // the fallback path would only repeat the same failure and make
                // an offline camera take twice as long to reject.
                if (error instanceof VigiError && (
                    error.kind === 'transport'
                    || error.kind === 'config'
                    || error.kind === 'auth'
                ))
                    throw error;
            }
        }

        if (lastError instanceof VigiError)
            throw lastError;
        throw new VigiError(
            'The camera did not return VIGI login information. Check the host/port and that this is a TP-Link VIGI camera.',
            'protocol',
        );
    }

    private async doLogin(): Promise<void> {
        const info = await this.getEncryptInfo();
        const login = buildLoginRequest(info, this.username, this.password);

        for (const path of ['/stok=/ds', '/']) {
            const response = await this.requestWithRetry(path, login.body, false, 'unsafe');
            if (response.status === 404)
                continue;

            // Only a 404 is a path fallback. A 401/403 is an authentication
            // answer, a 5xx is a server failure, and a 2xx non-JSON body means
            // this endpoint is not the VIGI login API. None of those should
            // send the password a second time: each attempt can count toward
            // an account lockout.
            if (response.status < 200 || response.status >= 300) {
                throw new VigiError(
                    `VIGI login failed (HTTP ${response.status}).`,
                    response.status === 401 || response.status === 403 ? 'auth' : 'protocol',
                    { status: response.status },
                );
            }

            const json = jsonObject(response.json);
            if (!json) {
                throw new VigiError(
                    `VIGI login returned a non-JSON response (HTTP ${response.status}). Check the host/port and that this is a TP-Link VIGI camera.`,
                    'protocol',
                    { status: response.status },
                );
            }

            const stok = json.stok
                || jsonObject(json.result)?.stok
                || jsonObject(json.params)?.stok;
            if (stok) {
                this.stok = String(stok);
                return;
            }

            const codeValue = json.error_code ?? jsonObject(json.result)?.error_code;
            if (codeValue !== undefined) {
                const code = Number(codeValue);
                throw new VigiError(
                    `VIGI login failed (error_code ${codeValue}). Check the admin password.`,
                    'auth',
                    { code: Number.isFinite(code) ? code : undefined },
                );
            }

            // A JSON answer without a stok is an authentication response. Do
            // not try another path: each login can count toward a lockout.
            break;
        }

        throw new VigiError(
            'VIGI login did not return a session token. Check the admin password and camera firmware.',
            'auth',
        );
    }

    private async ensureLogin(force = false, retryRejectedLogin = true): Promise<void> {
        if (this.closed)
            throw new VigiError('The VIGI connection is closed.', 'config');
        if (force)
            this.stok = undefined;
        if (this.stok)
            return;
        if (!this.loginPromise) {
            if (!retryRejectedLogin && this.rejectedLogin)
                throw this.rejectedLogin;
            this.loginPromise = this.doLogin().then(() => {
                this.rejectedLogin = undefined;
            }, error => {
                if (error instanceof VigiError && error.authLike)
                    this.rejectedLogin = error;
                throw error;
            }).finally(() => {
                this.loginPromise = undefined;
            });
        }
        await this.loginPromise;
    }

    private async callOnce<T>(method: 'get' | 'set' | 'do', comm: string, payload: unknown, stok: string, retryMode: RetryMode = 'read', options: VigiRequestOptions = {}): Promise<T> {
        if (!stok)
            throw new VigiError('The VIGI session is not authenticated.', 'auth');

        const response = await this.requestWithRetry(
            `/stok=${encodeURIComponent(stok)}/ds`,
            { method, [comm]: payload },
            true,
            retryMode,
            options.guard,
        );

        if (response.status === 401 || response.status === 403) {
            throw new VigiError(
                `The camera rejected the VIGI session (HTTP ${response.status}).`,
                'auth',
                { status: response.status },
            );
        }

        // A non-2xx JSON object such as `{}` from a proxy/404/5xx page is not a
        // successful camera answer. Treating it as success could report a
        // failed stop or preset write as applied.
        if (response.status < 200 || response.status >= 300) {
            throw new VigiError(
                `The camera returned HTTP ${response.status} for a VIGI request.`,
                response.status >= 500 ? 'transport' : 'protocol',
                { status: response.status, retryable: false, sent: true },
            );
        }

        const json = jsonObject(response.json);
        if (!json) {
            throw new VigiError(
                `The camera returned a non-object JSON response (HTTP ${response.status}). Is this a TP-Link VIGI camera?`,
                'protocol',
                { status: response.status, retryable: false },
            );
        }

        const codeValue = json.error_code ?? jsonObject(json.result)?.error_code;
        const code = codeValue === undefined ? undefined : Number(codeValue);
        if (codeValue !== undefined && code !== 0) {
            throw new VigiError(
                `Camera request failed (error_code ${codeValue}).`,
                'camera',
                { code: Number.isFinite(code) ? code : undefined },
            );
        }

        return json as T;
    }

    private async call<T>(method: 'get' | 'set' | 'do', comm: string, payload: unknown, retryMode: RetryMode = 'read', options: VigiRequestOptions = {}): Promise<T> {
        options.guard?.();
        if (options.allowLogin !== false)
            await this.ensureLogin(false, options.retryRejectedLogin !== false);
        options.guard?.();
        const usedStok = this.stok;
        if (!usedStok)
            throw new VigiError('The VIGI session is not authenticated.', 'auth');
        try {
            return await this.callOnce<T>(method, comm, payload, usedStok, retryMode, options);
        }
        catch (error) {
            if (error instanceof VigiError && error.authLike && options.allowLogin !== false) {
                options.guard?.();
                // Session expiry is expected after the camera's 10 minute idle
                // timeout. Capture the stok used by the failed request: two
                // concurrent requests can both see the expiry, but only the
                // request holding the current stok may clear and re-login.
                // Otherwise a slow failure could discard a freshly obtained
                // session and consume an extra password attempt.
                if (this.stok === usedStok) {
                    this.stok = undefined;
                    await this.ensureLogin(true, options.retryRejectedLogin !== false);
                }
                else {
                    // Another request already refreshed the session (or is
                    // refreshing it); wait for that login instead of starting
                    // another one.
                    await this.ensureLogin(false, options.retryRejectedLogin !== false);
                }
                const currentStok = this.stok;
                if (!currentStok)
                    throw error;
                return this.callOnce<T>(method, comm, payload, currentStok, retryMode, options);
            }
            throw error;
        }
    }

    private channelFields(): { channel?: number } {
        return this.channel > 0 ? { channel: this.channel } : {};
    }

    async getPtzConfig(): Promise<VigiPtzConfigResponse> {
        let response: any;
        try {
            response = await this.call<any>('get', 'ptz', {
                name: ['capability', 'basic_config', 'park_config'],
                ...this.channelFields(),
            });
        }
        catch (error) {
            // A model that supports PTZ but rejects one of the optional names
            // in a multi-name request would otherwise look unsupported. Retry
            // with the capability alone. A genuinely fixed camera returns the
            // same no-PTZ error here, which the controller maps to unsupported.
            if (!(error instanceof VigiError) || error.kind !== 'camera' || error.authLike)
                throw error;
            response = await this.call<any>('get', 'ptz', {
                name: ['capability'],
                ...this.channelFields(),
            });
        }

        const root = jsonObject(response);
        const ptz = jsonObject(root?.ptz) ?? jsonObject(root?.result?.ptz);
        if (!ptz)
            throw new VigiError('The camera did not return PTZ configuration.', 'protocol');
        if (ptz.capability || ptz.position_pan_range)
            return ptz.position_pan_range && !ptz.capability ? { capability: ptz } : ptz as VigiPtzConfigResponse;
        throw new VigiError('The camera did not return a PTZ capability object.', 'protocol');
    }

    async getParkConfig(): Promise<unknown> {
        const response = await this.call<any>('get', 'ptz', {
            name: ['park_config'],
            ...this.channelFields(),
        });
        const root = jsonObject(response);
        const ptz = jsonObject(root?.ptz) ?? jsonObject(root?.result?.ptz);
        if (!ptz)
            throw new VigiError('The camera did not return a park configuration.', 'protocol');
        // Some firmware wraps the values in park_config; others return the
        // fields directly under ptz.
        return ptz.park_config !== undefined ? ptz.park_config : ptz;
    }

    async getPresets(presetMax = 300): Promise<VigiPresetList> {
        let container: unknown;
        try {
            const response = await this.call<any>('get', 'preset', { name: ['preset'], ...this.channelFields() });
            container = response.preset ?? response.result?.preset;
        }
        catch (error) {
            // A firmware that only implements the paged read can reject the
            // primary `get`. Authentication/transport/protocol failures must
            // still propagate; only a camera-level rejection falls through.
            if (!(error instanceof VigiError) || error.kind !== 'camera' || error.authLike)
                throw error;
        }

        // `{}` means the primary response omitted its payload and paged reads
        // are required. An empty array or an explicit empty parallel-array
        // container means the camera really has zero presets.
        const hasPayload = Array.isArray(container)
            || (!!container && typeof container === 'object' && Object.keys(container).length > 0);
        if (hasPayload) {
            if (!isPresetListPayload(container))
                throw new VigiError('The camera returned an invalid preset list.', 'protocol');
            return parsePresets(container);
        }

        const maximum = Math.max(1, Math.min(300, presetMax || 300));
        const presets = new Map<string, VigiPresetList[number]>();
        let complete = true;
        for (let start = 1; start <= maximum; start += 32) {
            let page: any;
            try {
                page = await this.call<any>('do', 'preset', {
                    get_preset: { start_id: start, count: 32, ...this.channelFields() },
                });
            }
            catch (error) {
                // A page beyond a sparse list can be rejected instead of
                // returning an empty batch. Once data was read, treat a camera
                // error as a partial result instead of discarding it. It
                // cannot prove that an id absent from these pages is free.
                if (presets.size > 0
                    && error instanceof VigiError
                    && error.kind === 'camera'
                    && !error.authLike) {
                    complete = false;
                    break;
                }
                throw error;
            }
            const payload = page.preset ?? page.result?.preset ?? page;
            if (!isPresetListPayload(payload))
                throw new VigiError('The camera returned an invalid preset page.', 'protocol');
            const batch = parsePresets(payload);
            if (!batch.length)
                break;
            for (const preset of batch)
                presets.set(preset.id, preset);
        }
        const result = [...presets.values()].sort((a, b) => {
            const an = Number(a.id);
            const bn = Number(b.id);
            if (Number.isFinite(an) && Number.isFinite(bn))
                return an - bn;
            return a.id.localeCompare(b.id);
        });
        return complete ? result : incompletePresetList(result);
    }

    async getTours(): Promise<unknown> {
        const response = await this.call<any>('get', 'tour', {
            name: 'tour_config',
            table: 'tour',
            ...this.channelFields(),
        });
        return response.tour ?? response.result?.tour ?? response;
    }

    async getPtzStatus(): Promise<VigiPtzStatus> {
        const response = await this.call<any>('do', 'ptz', { get_ptz_status: { ...this.channelFields() } });
        const root = jsonObject(response);
        const ptz = jsonObject(root?.ptz) ?? jsonObject(root?.result?.ptz);
        if (ptz) {
            // `{ptz:{status:{...}}}` is the verified shape. Some firmware
            // returns the position fields directly under `ptz`; return that
            // object so the shared parser can unwrap it.
            return (jsonObject(ptz.status) ?? ptz) as VigiPtzStatus;
        }
        return response.ptz?.status ?? response.result?.ptz?.status ?? response.status ?? response;
    }

    async getDeviceInfo(): Promise<unknown> {
        const response = await this.call<any>('get', 'device_info', { name: ['basic_info'] });
        return response.device_info ?? response.result?.device_info ?? response;
    }

    async absoluteMove(move: VigiAbsoluteMove, options?: VigiRequestOptions): Promise<void> {
        await this.call('do', 'ptz', {
            absolute_move: {
                position_pan: formatFloat(move.pan),
                position_tilt: formatFloat(move.tilt),
                position_zoom: formatFloat(move.zoom),
                speed_pan: formatFloat(move.speedPan),
                speed_tilt: formatFloat(move.speedTilt),
                speed_zoom: formatFloat(move.speedZoom),
                ...this.channelFields(),
            },
        }, 'idempotent', options);
    }

    async relativeMove(move: VigiRelativeMove, options?: VigiRequestOptions): Promise<void> {
        await this.call('do', 'ptz', {
            relative_move: {
                translation_pan: formatFloat(move.pan),
                translation_tilt: formatFloat(move.tilt),
                translation_zoom: formatFloat(move.zoom),
                speed_pan: formatFloat(move.speedPan),
                speed_tilt: formatFloat(move.speedTilt),
                speed_zoom: formatFloat(move.speedZoom),
                ...this.channelFields(),
            },
        }, 'unsafe', options);
    }

    async continuousMove(move: VigiContinuousMove, options?: VigiRequestOptions): Promise<void> {
        await this.call('do', 'ptz', {
            continuous_move: {
                velocity_pan: formatFloat(move.pan),
                velocity_tilt: formatFloat(move.tilt),
                velocity_zoom: formatFloat(move.zoom),
                timeout: Math.round(move.timeout),
                ...this.channelFields(),
            },
        }, 'unsafe', options);
    }

    async stop(options?: VigiRequestOptions): Promise<void> {
        await this.call('do', 'ptz', {
            stop: {
                pan: '1',
                tilt: '1',
                zoom: '1',
                ...this.channelFields(),
            },
        }, 'idempotent', options);
    }

    async gotoHome(move: VigiHomeMove, options?: VigiRequestOptions): Promise<void> {
        const home: Record<string, number | string> = {};
        // The schema range is 1…64. Optional axes are omitted rather than
        // sending the normalized 0…1 value or a zero for a nonexistent axis.
        const setSpeed = (key: string, value: number | undefined) => {
            if (value !== undefined)
                home[key] = Math.max(1, Math.min(64, Math.round(value)));
        };
        setSpeed('speed_pan', move.speedPan);
        setSpeed('speed_tilt', move.speedTilt);
        setSpeed('speed_zoom', move.speedZoom);
        await this.call('do', 'ptz', {
            goto_home_position: {
                ...home,
                ...this.channelFields(),
            },
        }, 'idempotent', options);
    }

    async gotoPreset(id: string, options?: VigiRequestOptions): Promise<void> {
        await this.call('do', 'preset', {
            goto_preset: {
                id: String(id),
                ...this.channelFields(),
            },
        }, 'idempotent', options);
    }

    async setPreset(id: number, name: string, savePtz: boolean, options?: VigiRequestOptions): Promise<void> {
        await this.call('do', 'preset', {
            set_preset: {
                id,
                name,
                save_ptz: savePtz ? 1 : 0,
                ...this.channelFields(),
            },
        }, 'unsafe', options);
    }

    async removePreset(id: string, options?: VigiRequestOptions): Promise<void> {
        const numeric = Number(id);
        await this.call('do', 'preset', {
            remove_preset: {
                id: [Number.isFinite(numeric) ? numeric : id],
                ...this.channelFields(),
            },
        }, 'unsafe', options);
    }

    async operateTour(id: number, action: 'start' | 'stop' | 'pause', options?: VigiRequestOptions): Promise<void> {
        await this.call('do', 'tour', {
            operate_tour: {
                id,
                action,
                ...this.channelFields(),
            },
        }, 'unsafe', options);
    }

    async modifyTour(id: number, name: string, recurringTimes?: number, recurringDuration?: number, options?: VigiRequestOptions): Promise<void> {
        await this.call('do', 'tour', {
            modify_tour: {
                id,
                name,
                ...(recurringTimes === undefined ? {} : { recurring_times: recurringTimes }),
                ...(recurringDuration === undefined ? {} : { recurring_duration: recurringDuration }),
                ...this.channelFields(),
            },
        }, 'unsafe', options);
    }

    async setParkConfig(config: VigiParkConfig, options?: VigiRequestOptions): Promise<void> {
        // The schema defines only enabled/park_time/action_mode/action_id/type
        // inside park_config. Do not add a `channel` there; NVR park-write
        // channel placement is unverified and must be confirmed on hardware.
        await this.call('set', 'ptz', {
            park_config: {
                enabled: config.enabled ? 1 : 0,
                park_time: Math.round(config.parkTime),
                action_mode: config.actionMode,
                action_id: Math.round(config.actionId),
                type: config.type || 'id',
            },
        }, 'unsafe', options);
    }

    async quickPark(options?: VigiRequestOptions): Promise<void> {
        // The schema has no channel field for quick_park. A standalone camera
        // does not need one; NVR channel routing remains unverified.
        await this.call('do', 'ptz', { quick_park: null }, 'unsafe', options);
    }

    async calibrate(options?: VigiRequestOptions): Promise<void> {
        await this.call('do', 'ptz', { manual_cali: { ...this.channelFields() } }, 'unsafe', options);
    }

    close(): void {
        if (this.closed)
            return;
        this.closed = true;
        this.stok = undefined;
        this.closeAbort.abort();
        // Agent.destroy() only destroys sockets. Mark queued ClientRequests as
        // destroyed too, before the agent can give them replacement sockets.
        for (const request of this.requests)
            request.destroy(new VigiError('The VIGI connection is closed.', 'config'));
        this.agent.destroy();
    }
}
