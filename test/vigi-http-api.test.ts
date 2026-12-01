import assert from 'node:assert/strict';
import crypto from 'crypto';
import fs from 'fs';
import https from 'https';
import { IncomingMessage } from 'http';
import { AddressInfo } from 'net';
import path from 'path';
import test, { TestContext } from 'node:test';
import { createSecureContext } from 'tls';
import fixture from './fixtures/c540w.json';
import { md5UpperPassword } from '../src/vigi-auth';
import { VigiError } from '../src/vigi-error';
import { VigiHttpApi } from '../src/vigi-http-api';
import { PtzController } from '../src/ptz-controller';
import { PtzSession } from '../src/ptz-session';

interface MockState {
    loginCount: number;
    loginPosts: number;
    requests: any[];
    rejectNextAuth: boolean;
    htmlEncryptInfo: boolean;
    wrongPassword: boolean;
    delayAuthenticatedMs: number;
    ptzNoPtz: boolean;
    ptzAuthError: boolean;
    ptz40101: boolean;
    nullJson: boolean;
    encryptOnRootOnly: boolean;
    loginOnRootOnly: boolean;
    encryptErrorCode: boolean;
    loginEmpty: boolean;
    httpAuthError: boolean;
    pagedPresets: boolean;
    configFallback: boolean;
    alternateConfigShape: boolean;
    unwrappedPark: boolean;
    alternateStatus: boolean;
    flatStatus: boolean;
    oversizedResponse: boolean;
    emptyPtzConfig: boolean;
    missingPtzConfig: boolean;
    arrayJson: boolean;
    authenticatedStatus?: number;
    loginFailureStatus?: number;
    loginFailureHtml: boolean;
    rejectStok?: string;
    currentStok?: string;
    presetPayload?: unknown;
    presetPageError?: number;
    malformedPresetPage?: boolean;
    expirePresetsWithWrongPassword?: boolean;
    bareTours?: boolean;
    loginGate?: Promise<void>;
    authenticatedHook?: (body: any, req: IncomingMessage, send: (status: number, payload: any) => void) => boolean;
}

function createMockCamera() {
    const { publicKey, privateKey } = crypto.generateKeyPairSync('rsa', {
        modulusLength: 2048,
        publicKeyEncoding: { type: 'spki', format: 'der' },
        privateKeyEncoding: { type: 'pkcs8', format: 'pem' },
    });
    const publicKeyBase64 = publicKey.toString('base64');
    const state: MockState = {
        loginCount: 0,
        loginPosts: 0,
        requests: [],
        rejectNextAuth: false,
        htmlEncryptInfo: false,
        wrongPassword: false,
        delayAuthenticatedMs: 0,
        ptzNoPtz: false,
        ptzAuthError: false,
        ptz40101: false,
        nullJson: false,
        encryptOnRootOnly: false,
        loginOnRootOnly: false,
        encryptErrorCode: false,
        loginEmpty: false,
        httpAuthError: false,
        pagedPresets: false,
        configFallback: false,
        alternateConfigShape: false,
        unwrappedPark: false,
        alternateStatus: false,
        flatStatus: false,
        oversizedResponse: false,
        emptyPtzConfig: false,
        missingPtzConfig: false,
        arrayJson: false,
        loginFailureHtml: false,
    };

    const server = https.createServer({
        key: fs.readFileSync(path.join(__dirname, 'fixtures', 'test-key.pem')),
        cert: fs.readFileSync(path.join(__dirname, 'fixtures', 'test-cert.pem')),
    }, (req, res) => {
        const chunks: Buffer[] = [];
        req.on('data', chunk => chunks.push(chunk));
        req.on('end', () => {
            const text = Buffer.concat(chunks).toString('utf8');
            let body: any;
            try {
                body = JSON.parse(text);
            }
            catch {
                res.writeHead(400, { 'Content-Type': 'application/json' });
                res.end(JSON.stringify({ error_code: -1 }));
                return;
            }

            const send = (status: number, payload: any, delay = 0) => {
                const write = () => {
                    if (res.writableEnded || res.destroyed)
                        return;
                    res.writeHead(status, { 'Content-Type': 'application/json' });
                    res.end(JSON.stringify(payload));
                };
                if (delay)
                    setTimeout(write, delay);
                else
                    write();
            };

            if (body.user_management?.get_encrypt_info) {
                if (state.encryptOnRootOnly && req.url === '/stok=/ds') {
                    send(404, {});
                    return;
                }
                if (state.htmlEncryptInfo) {
                    res.writeHead(200, { 'Content-Type': 'text/html' });
                    res.end('<html><body>not a VIGI camera</body></html>');
                    return;
                }
                if (state.encryptErrorCode) {
                    send(200, { error_code: -64302 });
                    return;
                }
                send(200, {
                    error_code: -40401,
                    data: {
                        encrypt_type: ['1', '2'],
                        key_2: publicKeyBase64,
                        nonce: 'test-nonce',
                        passwdType: 'md5',
                    },
                });
                return;
            }

            if (body.login) {
                state.loginPosts++;
                if (state.loginFailureStatus) {
                    const status = state.loginFailureStatus;
                    if (state.loginFailureHtml) {
                        res.writeHead(status, { 'Content-Type': 'text/html' });
                        res.end('<html><body>login page</body></html>');
                        return;
                    }
                    send(status, {});
                    return;
                }
                if (state.loginOnRootOnly && req.url === '/stok=/ds') {
                    send(404, {});
                    return;
                }
                if (state.loginEmpty) {
                    send(200, {});
                    return;
                }
                if (state.wrongPassword) {
                    send(200, { error_code: -40401 });
                    return;
                }
                try {
                    const encrypted = decodeURIComponent(body.login.password);
                    const decrypted = crypto.privateDecrypt(
                        { key: privateKey, padding: crypto.constants.RSA_PKCS1_PADDING },
                        Buffer.from(encrypted, 'base64'),
                    ).toString();
                    if (decrypted !== `${md5UpperPassword('secret')}:test-nonce`) {
                        send(200, { error_code: -40401 });
                        return;
                    }
                }
                catch {
                    send(200, { error_code: -40401 });
                    return;
                }
                state.loginCount++;
                state.currentStok = `test-stok-${state.loginCount}`;
                const loginResponse = { error_code: 0, stok: state.currentStok };
                if (state.loginGate)
                    void state.loginGate.then(() => send(200, loginResponse));
                else
                    send(200, loginResponse);
                return;
            }

            if (!state.currentStok || req.url !== `/stok=${state.currentStok}/ds`) {
                send(401, { error_code: -40401 });
                return;
            }

            state.requests.push(body);
            if (state.authenticatedHook?.(body, req, send))
                return;
            if (state.rejectStok && req.url === `/stok=${state.rejectStok}/ds`) {
                send(200, { error_code: -40401 });
                return;
            }
            if (state.authenticatedStatus) {
                send(state.authenticatedStatus, {});
                return;
            }
            if (state.nullJson) {
                res.writeHead(200, { 'Content-Type': 'application/json' });
                res.end('null');
                return;
            }
            if (state.rejectNextAuth) {
                state.rejectNextAuth = false;
                send(200, { error_code: -40401 });
                return;
            }
            if (state.httpAuthError) {
                send(401, { error_code: -40401 });
                return;
            }
            if (state.oversizedResponse) {
                res.writeHead(200, { 'Content-Type': 'application/json' });
                res.end('{"data":"' + 'x'.repeat(4 * 1024 * 1024 + 1) + '"}');
                return;
            }
            if (state.arrayJson) {
                send(200, []);
                return;
            }

            const delay = state.delayAuthenticatedMs;
            if (body.method === 'get' && body.ptz) {
                if (state.ptzAuthError) {
                    send(200, { error_code: -40401 });
                    return;
                }
                if (state.ptz40101) {
                    send(200, { error_code: -40101 });
                    return;
                }
                if (state.ptzNoPtz) {
                    send(200, { error_code: -40106 });
                    return;
                }
                if (state.configFallback && body.ptz.name?.length > 1) {
                    send(200, { error_code: -64302 });
                    return;
                }
                if (state.emptyPtzConfig) {
                    send(200, { error_code: 0, ptz: {} }, delay);
                    return;
                }
                if (state.missingPtzConfig) {
                    send(200, { error_code: 0 }, delay);
                    return;
                }
                if (state.alternateConfigShape) {
                    send(200, { error_code: 0, ptz: fixture.capability }, delay);
                    return;
                }
                if (state.unwrappedPark && body.ptz.name?.includes?.('park_config')) {
                    send(200, { error_code: 0, ptz: { ...fixture.park_config } }, delay);
                    return;
                }
                send(200, {
                    error_code: 0,
                    ptz: {
                        capability: fixture.capability,
                        basic_config: fixture.basic_config,
                        park_config: fixture.park_config,
                    },
                }, delay);
                return;
            }
            if (body.method === 'get' && body.preset) {
                if (state.expirePresetsWithWrongPassword) {
                    state.wrongPassword = true;
                    send(200, { error_code: -40401 });
                    return;
                }
                if (state.presetPayload !== undefined) {
                    send(200, { error_code: 0, preset: state.presetPayload });
                    return;
                }
                if (state.pagedPresets) {
                    send(200, { error_code: 0, preset: {} }, delay);
                    return;
                }
                send(200, { error_code: 0, preset: { preset: fixture.presets } }, delay);
                return;
            }
            if (body.method === 'do' && body.preset?.get_preset) {
                const start = Number(body.preset.get_preset.start_id);
                if (start > 1 && state.presetPageError !== undefined) {
                    send(200, { error_code: state.presetPageError });
                    return;
                }
                if (start > 1 && state.malformedPresetPage) {
                    send(200, { error_code: 0, preset: { count: 8 } });
                    return;
                }
                let presets: any;
                if (start === 1) {
                    const ids = Array.from({ length: 32 }, (_, index) => String(index + 1));
                    presets = { id: ids, name: ids.map(id => `Page%20${id}`) };
                }
                else if (start === 33) {
                    presets = { id: ['33', '34'], name: ['Last%20one', 'Last%20two'] };
                }
                else {
                    presets = { id: [], name: [] };
                }
                send(200, { error_code: 0, preset: presets }, delay);
                return;
            }
            if (body.method === 'get' && body.tour) {
                send(200, { error_code: 0, tour: state.bareTours ? [{ id: 1, name: 'Bare%20Tour', index: 0 }] : fixture.tours }, delay);
                return;
            }
            if (body.method === 'get' && body.device_info) {
                send(200, { error_code: 0, device_info: fixture.device_info }, delay);
                return;
            }
            if (body.method === 'do' && body.ptz?.get_ptz_status) {
                send(200, {
                    error_code: 0,
                    ...(state.alternateStatus
                        ? { status: fixture.status }
                        : state.flatStatus
                            ? { ptz: fixture.status }
                            : { ptz: { status: fixture.status } }),
                }, delay);
                return;
            }
            send(200, { error_code: 0, ptz: {}, preset: {}, tour: {} }, delay);
        });
    });

    return { server, state };
}

async function withCamera(t: TestContext, action: (api: VigiHttpApi, state: MockState) => Promise<void>, options: { channel?: number; requestRetries?: number; readTimeoutMs?: number } = {}) {
    const { server, state } = createMockCamera();
    await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
    const port = (server.address() as AddressInfo).port;
    const api = new VigiHttpApi({
        host: '127.0.0.1',
        port,
        username: 'admin',
        password: 'secret',
        channel: options.channel,
        requestRetries: options.requestRetries ?? 0,
        retryDelayMs: 0,
        connectTimeoutMs: 1000,
        readTimeoutMs: options.readTimeoutMs ?? 1000,
        writeTimeoutMs: 1000,
    });
    t.after(() => {
        api.close();
        server.closeAllConnections?.();
        server.close();
    });
    await action(api, state);
}

function deferred() {
    let resolve!: () => void;
    const promise = new Promise<void>(res => { resolve = res; });
    return { promise, resolve };
}

async function waitFor(predicate: () => boolean): Promise<void> {
    const deadline = Date.now() + 2000;
    while (!predicate()) {
        assert.ok(Date.now() < deadline, 'the expected camera request should arrive');
        await new Promise(resolve => setTimeout(resolve, 5));
    }
}

test('an absolute transport retry cannot replay movement after an acknowledged stop', async t => {
    await withCamera(t, async (api, state) => {
        const controller = new PtzController({ api });
        t.after(() => controller.dispose());
        await controller.detect();
        const events: string[] = [];
        let firstRequest: IncomingMessage | undefined;
        state.authenticatedHook = (body, req, send) => {
            if (body.ptz?.absolute_move) {
                events.push('absolute');
                if (!firstRequest) {
                    firstRequest = req;
                    return true;
                }
            }
            else if (body.ptz?.stop) {
                events.push('stop');
            }
            send(200, { error_code: 0 });
            return true;
        };
        const movement = assert.rejects(
            controller.command({ movement: 'Absolute', pan: 0.5, tilt: 0.5 }),
            /cancelled/,
        );
        await waitFor(() => !!firstRequest);
        await controller.forceStop();
        firstRequest!.socket.destroy();
        await movement;
        assert.deepEqual(events, ['absolute', 'stop']);
    }, { requestRetries: 1 });
});

for (const stop of ['explicit stop', 'watchdog stop'] as const) {
    test(`a late expired-session response cannot replay continuous movement after ${stop}`, async t => {
        await withCamera(t, async (api, state) => {
            const controller = new PtzController({ api, stopGraceMs: 0 });
            t.after(() => controller.dispose());
            await controller.detect();
            const events: string[] = [];
            let rejectFirst: (() => void) | undefined;
            state.authenticatedHook = (body, _req, send) => {
                if (body.ptz?.continuous_move) {
                    events.push('continuous');
                    if (!rejectFirst) {
                        rejectFirst = () => send(200, { error_code: -40401 });
                        return true;
                    }
                }
                else if (body.ptz?.stop) {
                    events.push('stop');
                }
                send(200, { error_code: 0 });
                return true;
            };
            const movement = assert.rejects(
                controller.command({ movement: 'Continuous', pan: 0.5, timeout: stop === 'watchdog stop' ? 100 : 2000 }),
                /cancelled/,
            );
            await waitFor(() => !!rejectFirst);
            if (stop === 'explicit stop')
                await controller.forceStop();
            else
                await waitFor(() => events.includes('stop'));
            rejectFirst!();
            await movement;
            assert.deepEqual(events, ['continuous', 'stop']);
            assert.equal(state.loginPosts, 1, 'cancelled movement must not initiate another login');
        });
    });
}

const guardedWrites: Record<string, (controller: PtzController, guard: () => void) => Promise<unknown>> = {
    savePreset: (controller, guard) => controller.savePreset('New preset', 6, guard),
    renamePreset: (controller, guard) => controller.renamePreset('1', 'Renamed', guard),
    deletePreset: (controller, guard) => controller.deletePreset('1', guard),
    startTour: (controller, guard) => controller.operateTour(1, 'start', guard),
    modifyTour: (controller, guard) => controller.modifyTour(1, 'Renamed', undefined, undefined, guard),
    savePark: (controller, guard) => controller.savePark(controller.getParkConfig()!, guard),
    quickPark: (controller, guard) => controller.quickPark(guard),
    calibrate: (controller, guard) => controller.calibrate(guard),
};

for (const [name, action] of Object.entries(guardedWrites)) {
    test(`revoking write authorization during re-login prevents ${name} replay`, async t => {
        await withCamera(t, async (api, state) => {
            const controller = new PtzController({ api });
            t.after(() => controller.dispose());
            await controller.detect();
            const gate = deferred();
            t.after(gate.resolve);
            state.loginGate = gate.promise;
            state.rejectNextAuth = true;
            state.requests.length = 0;
            let allowWrites = true;
            const write = assert.rejects(action(controller, () => {
                if (!allowWrites)
                    throw new VigiError('Writes revoked', 'config');
            }), /Writes revoked/);
            await waitFor(() => state.loginPosts === 2);
            allowWrites = false;
            gate.resolve();
            await write;
            assert.equal(state.requests.length, 1, 'only the initial, auth-rejected mutation may be sent');
        });
    });
}

test('auth-failure cleanup does not submit rejected credentials again', async t => {
    await withCamera(t, async (api, state) => {
        const values = new Map<string, string>();
        const session = new PtzSession({
            storage: {
                getItem: key => values.get(key),
                setItem: (key, value) => { values.set(key, value); },
                removeItem: key => { values.delete(key); },
            },
            getConnection: async () => ({
                host: api.host, port: api.port, username: 'admin', password: 'secret', channel: 0,
            }),
            getControllerOptions: () => ({
                profile: 'auto', toggles: {}, defaultSpeed: 0.5, continuousTimeoutMs: 2000,
                stopGraceMs: 100, invertPan: false, invertTilt: false,
            }),
            createClient: () => api,
            console: { log() {}, warn() {}, error() {} },
            shouldRedetect: () => false,
        });
        t.after(() => session.dispose());
        await session.detect();
        state.rejectNextAuth = true;
        state.wrongPassword = true;
        await assert.rejects(session.command({ movement: 'Relative', pan: 0.1 }), /login failed/);
        assert.equal(session.getState(), 'error');
        assert.equal(state.loginPosts, 2, 'one successful initial login and only one rejected refresh');
    });
});

test('cleanup stops neither create a session nor refresh an expired one', async t => {
    await withCamera(t, async (api, state) => {
        await assert.rejects(api.stop({ allowLogin: false }), /not authenticated/);
        assert.equal(state.loginPosts, 0);
        await api.getDeviceInfo();
        await api.stop({ allowLogin: false });
        assert.equal(state.requests[state.requests.length - 1]?.ptz?.stop?.pan, '1');
        state.rejectNextAuth = true;
        await assert.rejects(api.stop({ allowLogin: false }), (error: unknown) =>
            error instanceof VigiError && error.authLike);
        assert.equal(state.loginPosts, 1, 'a cleanup stop may only use the existing session');
    });
});

test('conditional cleanup refreshes expired sessions but does not repeat a rejected login', async t => {
    await withCamera(t, async (api, state) => {
        state.wrongPassword = true;
        await assert.rejects(api.getDeviceInfo(), (error: unknown) =>
            error instanceof VigiError && error.authLike);
        const cleanup = { retryRejectedLogin: false };
        for (let attempt = 0; attempt < 2; attempt++)
            await assert.rejects(api.stop(cleanup));
        assert.equal(state.loginPosts, 1, 'cleanup must reuse the known rejection instead of submitting it again');

        state.wrongPassword = false;
        await api.getDeviceInfo();
        assert.equal(state.loginPosts, 2, 'an explicit operation can retry credentials');
        state.currentStok = 'expired';
        await api.stop(cleanup);
        assert.equal(state.loginPosts, 3, 'cleanup may refresh a token when no login was rejected');
    });
});

test('write authorization is rechecked after waiting for an agent socket', async t => {
    await withCamera(t, async (api, state) => {
        await api.getDeviceInfo();
        state.requests.length = 0;
        const release: (() => void)[] = [];
        state.authenticatedHook = (body, _req, send) => {
            if (body.ptz?.get_ptz_status) {
                release.push(() => send(200, { error_code: 0 }));
                return true;
            }
            return false;
        };
        t.after(() => release.forEach(send => send()));
        const reads = Promise.all(Array.from({ length: 4 }, () => api.getPtzStatus()));
        await waitFor(() => release.length === 4);
        let allowWrites = true;
        const write = assert.rejects(api.setPreset(6, 'Queued', true, {
            guard: () => {
                if (!allowWrites)
                    throw new VigiError('Writes revoked', 'config');
            },
        }), /Writes revoked/);
        await waitFor(() => (api as any).requests.size === 5);
        allowWrites = false;
        release.forEach(send => send());
        await Promise.all([reads, write]);
        assert.equal(state.requests.some(body => body.preset?.set_preset), false);
    });
});

test('write authorization is rechecked after the TLS handshake before sending the body', { timeout: 5000 }, async t => {
    const key = fs.readFileSync(path.join(__dirname, 'fixtures', 'test-key.pem'));
    const cert = fs.readFileSync(path.join(__dirname, 'fixtures', 'test-cert.pem'));
    const context = createSecureContext({ key, cert });
    const handshaking = deferred();
    const gate = deferred();
    let requests = 0;
    const server = https.createServer({
        key,
        cert,
        SNICallback: (_hostname, callback) => {
            handshaking.resolve();
            void gate.promise.then(() => callback(null, context));
        },
    }, (_req, res) => {
        requests++;
        res.end('{"error_code":0}');
    });
    await new Promise<void>(resolve => server.listen(0, resolve));
    const api = new VigiHttpApi({
        host: 'localhost',
        port: (server.address() as AddressInfo).port,
        password: 'secret',
        requestRetries: 0,
        connectTimeoutMs: 1000,
    });
    // Isolate transmission from login: only this action's fresh TLS handshake
    // is gated, not the shared authentication handshake.
    (api as any).stok = 'authenticated-token';
    t.after(() => {
        gate.resolve();
        api.close();
        server.closeAllConnections();
        server.close();
    });
    let allowWrites = true;
    const write = assert.rejects(api.setPreset(6, 'Not sent', true, {
        guard: () => {
            if (!allowWrites)
                throw new VigiError('Writes revoked', 'config');
        },
    }), /Writes revoked/);
    await handshaking.promise;
    allowWrites = false;
    gate.resolve();
    await write;
    assert.equal(requests, 0);
});

test('close aborts active and agent-queued camera actions without transmitting queued requests', async t => {
    await withCamera(t, async (api, state) => {
        await api.getDeviceInfo();
        state.requests.length = 0;
        state.delayAuthenticatedMs = 500;
        const pending = Promise.allSettled(Array.from({ length: 8 }, () => api.operateTour(1, 'start')));
        const deadline = Date.now() + 1000;
        while (state.requests.length < 4) {
            assert.ok(Date.now() < deadline, 'four requests should occupy all sockets');
            await new Promise(resolve => setTimeout(resolve, 5));
        }
        api.close();
        const results = await pending;
        assert.equal(state.requests.length, 4, 'queued tour actions must never reach the server');
        for (const result of results) {
            assert.equal(result.status, 'rejected');
            if (result.status === 'rejected') {
                assert.ok(result.reason instanceof VigiError);
                assert.equal(result.reason.kind, 'config');
                assert.match(result.reason.message, /closed/);
            }
        }
        assert.equal((api as any).requests.size, 0);
    });
});

test('unrecognized preset payloads cannot certify an empty list or authorize auto-id writes', async t => {
    await withCamera(t, async (api, state) => {
        for (const payload of [{ count: 40 }, { id: [null] }, [{}], { id: null }]) {
            state.presetPayload = payload;
            await assert.rejects(api.getPresets(), (error: unknown) =>
                error instanceof VigiError && error.kind === 'protocol');
        }
        const controller = new PtzController({ api });
        t.after(() => controller.dispose());
        await controller.detect();
        assert.equal(controller.isPresetListKnown(), false);
        await assert.rejects(controller.savePreset('Do not overwrite'), /preset list is unavailable/);
        assert.equal(state.requests.some(request => request.preset?.set_preset), false);
    });
});

test('later-page errors preserve partial presets but block automatic slot allocation', async t => {
    await withCamera(t, async (api, state) => {
        state.pagedPresets = true;
        state.presetPageError = -64302;
        const list = await api.getPresets();
        assert.equal(list.length, 32);
        assert.equal(list.complete, false);
        const controller = new PtzController({ api });
        t.after(() => controller.dispose());
        await controller.detect();
        assert.equal(controller.getPresets().length, 32);
        await assert.rejects(controller.savePreset('Do not overwrite 33'), /incomplete/);
        assert.equal(state.requests.some(request => request.preset?.set_preset), false);
        await controller.savePreset('Explicit slot', 40);
        assert.equal(state.requests.find(request => request.preset?.set_preset)?.preset.set_preset.id, 40);
    });
});

test('a malformed later preset page rejects instead of certifying a partial list', async t => {
    await withCamera(t, async (api, state) => {
        state.pagedPresets = true;
        state.malformedPresetPage = true;
        await assert.rejects(api.getPresets(), (error: unknown) =>
            error instanceof VigiError && error.kind === 'protocol');
    });
});

test('an optional preset read with an expired session and changed password attempts login only once', async t => {
    await withCamera(t, async (api, state) => {
        state.expirePresetsWithWrongPassword = true;
        const controller = new PtzController({ api });
        t.after(() => controller.dispose());
        const result = await controller.detect();
        assert.equal(result.state, 'error');
        assert.equal(result.errorKind, 'auth');
        assert.equal(state.loginPosts, 2, 'one successful initial login and one failed refresh');
        assert.equal(state.requests.some(request => request.tour), false);
        assert.equal(state.requests.some(request => request.ptz?.get_ptz_status), false);
    });
});

test('bare-array tour API responses survive controller detection', async t => {
    await withCamera(t, async (api, state) => {
        state.bareTours = true;
        const controller = new PtzController({ api });
        t.after(() => controller.dispose());
        await controller.detect();
        assert.equal(controller.getTours()[0]?.name, 'Bare Tour');
        assert.equal(controller.getTours()[0]?.index, 0);
    });
});

test('VigiHttpApi logs in once and reads capability, presets, status and device info', async t => {
    await withCamera(t, async (api, state) => {
        const config = await api.getPtzConfig();
        assert.equal((config.capability as any).position_pan_range[0], '-1.000000');

        const presets = await api.getPresets();
        assert.deepEqual(presets.map(preset => preset.name), [
            'Alpha Point',
            'Bravo Point',
            'Charlie Point',
            'Delta Point',
            'Echo Point',
        ]);

        const status = await api.getPtzStatus();
        assert.equal((status as any).status_pan, 'idle');

        const info = await api.getDeviceInfo();
        assert.equal((info as any).basic_info.device_model, 'VIGI%20C540-W');

        assert.equal(state.loginCount, 1);
        assert.equal(state.requests.length, 4);
    });
});

test('VigiHttpApi formats movement payloads as strings', async t => {
    await withCamera(t, async (api, state) => {
        await api.absoluteMove({
            pan: 0.25,
            tilt: -0.5,
            zoom: 0,
            speedPan: 0.75,
            speedTilt: 0.25,
            speedZoom: 0.5,
        });
        await api.continuousMove({ pan: 0.5, tilt: -0.25, zoom: 0, timeout: 1500 });
        await api.setPreset(6, 'New view', true);
        await api.stop();

        const absolute = state.requests.find(request => request.ptz?.absolute_move)?.ptz.absolute_move;
        assert.equal(absolute.position_pan, '0.250000');
        assert.equal(absolute.position_tilt, '-0.500000');
        assert.equal(absolute.position_zoom, '0.000000');
        assert.equal(absolute.speed_pan, '0.750000');
        assert.equal(absolute.speed_tilt, '0.250000');
        assert.equal(absolute.speed_zoom, '0.500000');

        const continuous = state.requests.find(request => request.ptz?.continuous_move)?.ptz.continuous_move;
        assert.equal(continuous.velocity_pan, '0.500000');
        assert.equal(continuous.velocity_tilt, '-0.250000');
        assert.equal(continuous.timeout, 1500);

        const preset = state.requests.find(request => request.preset?.set_preset)?.preset.set_preset;
        assert.equal(preset.id, 6);
        assert.equal(preset.name, 'New view');
        assert.equal(preset.save_ptz, 1);

        const stop = state.requests.find(request => request.ptz?.stop)?.ptz.stop;
        assert.equal(stop.pan, '1');
        assert.equal(stop.tilt, '1');
        assert.equal(stop.zoom, '1');
    });
});

test('VigiHttpApi includes channel only when non-zero', async t => {
    await withCamera(t, async (api, state) => {
        await api.stop();
        assert.equal(state.requests[0].ptz.stop.channel, undefined);
    });

    await withCamera(t, async (api, state) => {
        await api.stop();
        assert.equal(state.requests[0].ptz.stop.channel, 2);
    }, { channel: 2 });
});

test('a camera session expiry is retried with exactly one fresh login', async t => {
    await withCamera(t, async (api, state) => {
        await api.getPtzStatus();
        assert.equal(state.loginCount, 1);
        state.rejectNextAuth = true;
        await api.getPtzStatus();
        assert.equal(state.loginCount, 2);
    });
});

test('an HTML response is a protocol error, not a crash', async t => {
    await withCamera(t, async (api, state) => {
        state.htmlEncryptInfo = true;
        await assert.rejects(api.getPtzConfig(), (error: unknown) => {
            return error instanceof VigiError && error.kind === 'protocol';
        });
    });
});

test('a wrong password is an auth error and is not retried', async t => {
    await withCamera(t, async (api, state) => {
        state.wrongPassword = true;
        await assert.rejects(api.getPtzConfig(), (error: unknown) => {
            return error instanceof VigiError && error.kind === 'auth';
        });
        assert.equal(state.loginCount, 0);
    });
});

test('read timeouts use the configured transport retry count', async t => {
    await withCamera(t, async (api, state) => {
        state.delayAuthenticatedMs = 1200;
        await assert.rejects(api.getPtzConfig(), (error: unknown) => {
            return error instanceof VigiError && error.kind === 'transport';
        });
        assert.equal(state.requests.length, 2);
    }, { requestRetries: 1, readTimeoutMs: 1000 });
});

test('VigiHttpApi formats preset, tour, park and calibration payloads', async t => {
    await withCamera(t, async (api, state) => {
        await api.gotoPreset('3');
        await api.removePreset('4');
        await api.operateTour(1, 'start');
        await api.modifyTour(1, 'Night patrol', 3, 60000);
        await api.setParkConfig({
            enabled: true,
            parkTime: 30,
            actionMode: 'preset',
            actionId: 1,
            type: 'id',
        });
        await api.quickPark();
        await api.calibrate();

        const goto = state.requests.find(request => request.preset?.goto_preset)?.preset.goto_preset;
        assert.equal(goto.id, '3');

        const remove = state.requests.find(request => request.preset?.remove_preset)?.preset.remove_preset;
        assert.deepEqual(remove.id, [4]);

        const tour = state.requests.find(request => request.tour?.operate_tour)?.tour.operate_tour;
        assert.deepEqual(tour, { id: 1, action: 'start' });

        const modify = state.requests.find(request => request.tour?.modify_tour)?.tour.modify_tour;
        assert.equal(modify.name, 'Night patrol');
        assert.equal(modify.recurring_times, 3);
        assert.equal(modify.recurring_duration, 60000);

        const park = state.requests.find(request => request.ptz?.park_config)?.ptz.park_config;
        assert.equal(park.enabled, 1);
        assert.equal(park.park_time, 30);
        assert.equal(park.action_mode, 'preset');
        assert.equal(park.action_id, 1);
        assert.equal(park.type, 'id');

        assert.equal(state.requests.some(request => request.ptz?.quick_park === null), true);
        assert.equal(state.requests.some(request => request.ptz?.manual_cali), true);
    });
});

test('VigiHttpApi calibrates the configured channel', async t => {
    await withCamera(t, async (api, state) => {
        await api.calibrate();
        const calibration = state.requests.find(request => request.ptz?.manual_cali)?.ptz.manual_cali;
        assert.equal(calibration.channel, 2);
    }, { channel: 2 });
});


test('a fixed camera returns a camera -40106 after the capability-only fallback', async t => {
    await withCamera(t, async (api, state) => {
        state.ptzNoPtz = true;
        await assert.rejects(api.getPtzConfig(), (error: unknown) => {
            return error instanceof VigiError && error.kind === 'camera' && error.code === -40106;
        });
        assert.equal(state.requests.length, 2);
    });
});


test('controller and real VigiHttpApi detect and move end-to-end', async t => {
    await withCamera(t, async (api, state) => {
        const controller = new PtzController({
            api,
            console: { log() {}, warn() {}, error() {} },
        });
        t.after(() => controller.dispose());

        const result = await controller.detect();
        assert.equal(result.state, 'ready');
        assert.equal(controller.getCapability().pan, true);
        assert.equal(controller.getCapability().tilt, true);
        assert.equal(controller.getCapability().zoom, false);
        assert.equal(controller.getPresets()[0].name, 'Alpha Point');
        assert.equal(controller.getTours()[0].name, 'Patrol 1');
        assert.equal(controller.getParkConfig()?.actionMode, 'tour');
        assert.equal(controller.getScryptedCapabilities().presets['1'], 'Alpha Point');

        await controller.command({
            movement: 'Absolute',
            pan: 0.1,
            tilt: -0.1,
            speed: { pan: 0.5, tilt: 0.5 },
        });
        await controller.command({ movement: 'Preset', preset: 'Charlie Point' });
        await controller.command({ movement: 'Relative', pan: 0.1, tilt: 0 });
        await controller.command({ movement: 'Continuous', pan: 0.5, tilt: 0, timeout: 500 });
        await controller.stop();

        const absolute = state.requests.find(request => request.ptz?.absolute_move)?.ptz.absolute_move;
        assert.equal(absolute.position_pan, '0.100000');
        assert.equal(absolute.position_tilt, '-0.100000');
        assert.equal(absolute.speed_pan, '0.500000');

        const preset = state.requests.find(request => request.preset?.goto_preset)?.preset.goto_preset;
        assert.equal(preset.id, '3');

        const relative = state.requests.find(request => request.ptz?.relative_move)?.ptz.relative_move;
        assert.equal(relative.translation_pan, '0.100000');

        const continuous = state.requests.find(request => request.ptz?.continuous_move)?.ptz.continuous_move;
        assert.equal(continuous.velocity_pan, '0.500000');
        assert.equal(continuous.timeout, 500);

        assert.equal(state.requests.some(request => request.ptz?.stop), true);
    });
});


test('NVR channel is included in status, preset, tour, config and park writes', async t => {
    await withCamera(t, async (api, state) => {
        await api.getPtzStatus();
        await api.getPresets();
        await api.getTours();
        await api.getPtzConfig();
        await api.getParkConfig();
        await api.setParkConfig({
            enabled: true,
            parkTime: 30,
            actionMode: 'preset',
            actionId: 1,
            type: 'id',
        });

        assert.equal(state.requests.find(request => request.ptz?.get_ptz_status)?.ptz.get_ptz_status.channel, 2);
        assert.equal(state.requests.find(request => request.preset?.name)?.preset.channel, 2);
        assert.equal(state.requests.find(request => request.tour?.table)?.tour.channel, 2);
        assert.equal(state.requests.find(request => Array.isArray(request.ptz?.name) && request.ptz.name.includes('capability'))?.ptz.channel, 2);
        assert.equal(state.requests.find(request => request.ptz?.name?.includes?.('park_config'))?.ptz.channel, 2);
        // The schema defines no channel inside park_config.
        assert.equal(state.requests.find(request => request.ptz?.park_config)?.ptz.park_config.channel, undefined);
    }, { channel: 2 });
});

test('a JSON null response is a structured protocol error', async t => {
    await withCamera(t, async (api, state) => {
        state.nullJson = true;
        await assert.rejects(api.getPtzStatus(), (error: unknown) => {
            return error instanceof VigiError && error.kind === 'protocol';
        });
    });
});

test('an auth-like PTZ read re-logins once and does not enter the capability fallback', async t => {
    await withCamera(t, async (api, state) => {
        state.ptzAuthError = true;
        await assert.rejects(api.getPtzConfig(), (error: unknown) => {
            return error instanceof VigiError && error.authLike;
        });
        assert.equal(state.loginCount, 2);
        assert.equal(state.requests.filter(request => request.ptz && request.method === 'get').length, 2);
    });
});

test('a relative move is not retried after its request was sent', async t => {
    await withCamera(t, async (api, state) => {
        state.delayAuthenticatedMs = 1200;
        await assert.rejects(api.relativeMove({ pan: 0.1, tilt: 0, zoom: 0, speedPan: 0.5, speedTilt: 0.5, speedZoom: 0.5 }), (error: unknown) => {
            return error instanceof VigiError && error.kind === 'transport';
        });
        assert.equal(state.requests.filter(request => request.ptz?.relative_move).length, 1);
    }, { requestRetries: 1, readTimeoutMs: 1000 });
});

test('invalid ports and channels are configuration errors', () => {
    assert.throws(() => new VigiHttpApi({ host: '127.0.0.1', password: 'secret', port: 0 }), (error: unknown) => {
        return error instanceof VigiError && error.kind === 'config';
    });
    assert.throws(() => new VigiHttpApi({ host: '127.0.0.1', password: 'secret', channel: -1 }), (error: unknown) => {
        return error instanceof VigiError && error.kind === 'config';
    });
    assert.throws(() => new VigiHttpApi({ host: '127.0.0.1', password: 'secret', channel: 257 }), (error: unknown) => {
        return error instanceof VigiError && error.kind === 'config';
    });
});

test('a preset write is not retried after its request was sent', async t => {
    await withCamera(t, async (api, state) => {
        state.delayAuthenticatedMs = 1200;
        await assert.rejects(api.setPreset(6, 'New view', true), (error: unknown) => {
            return error instanceof VigiError && error.kind === 'transport';
        });
        assert.equal(state.requests.filter(request => request.preset?.set_preset).length, 1);
    }, { requestRetries: 1, readTimeoutMs: 1000 });
});

test('the HTTP client validates required settings and clamps timeout bounds', () => {
    assert.throws(() => new VigiHttpApi({ host: '', password: 'secret' }), /host is required/);
    assert.throws(() => new VigiHttpApi({ host: '127.0.0.1', password: '' }), /password is required/);
    assert.throws(() => new VigiHttpApi({ host: '127.0.0.1', password: 'x', port: 70000 }), /port/);
    assert.throws(() => new VigiHttpApi({ host: '127.0.0.1', password: 'x', channel: 1.5 }), /channel/);

    const api = new VigiHttpApi({
        host: '127.0.0.1',
        password: 'secret',
        connectTimeoutMs: 0,
        readTimeoutMs: 999999,
        writeTimeoutMs: -1,
        requestRetries: 99,
        retryDelayMs: -1,
    });
    assert.equal(api.connectTimeoutMs, 1000);
    assert.equal(api.readTimeoutMs, 60000);
    assert.equal(api.writeTimeoutMs, 1000);
    assert.equal(api.requestRetries, 5);
    assert.equal(api.retryDelayMs, 0);
    api.close();
    api.close();
});

test('a closed client rejects further requests', async () => {
    const api = new VigiHttpApi({ host: '127.0.0.1', password: 'secret' });
    api.close();
    await assert.rejects(api.getPtzStatus(), (error: unknown) => {
        return error instanceof VigiError && error.kind === 'config';
    });
});

test('parallel requests share exactly one login', async t => {
    await withCamera(t, async (api, state) => {
        await Promise.all([api.getPtzStatus(), api.getPresets(), api.getTours(), api.getDeviceInfo()]);
        assert.equal(state.loginCount, 1);
    });
});

test('encrypt information and login fall back to the root path when needed', async t => {
    await withCamera(t, async (api, state) => {
        state.encryptOnRootOnly = true;
        const config = await api.getPtzConfig();
        assert.equal((config.capability as any).position_pan_range[0], '-1.000000');
        assert.equal(state.loginCount, 1);
    });

    await withCamera(t, async (api, state) => {
        state.loginOnRootOnly = true;
        const status = await api.getPtzStatus();
        assert.equal((status as any).status_pan, 'idle');
        assert.equal(state.loginCount, 1);
        assert.equal(state.loginPosts, 2);
    });
});

test('an encrypt-info error code and an empty login are structured errors', async t => {
    await withCamera(t, async (api, state) => {
        state.encryptErrorCode = true;
        await assert.rejects(api.getPtzConfig(), (error: unknown) => {
            return error instanceof VigiError && error.kind === 'config' && /login-information/.test(error.message);
        });
        assert.equal(state.requests.length, 0);
    });

    await withCamera(t, async (api, state) => {
        state.loginEmpty = true;
        await assert.rejects(api.getPtzConfig(), (error: unknown) => {
            return error instanceof VigiError && error.kind === 'auth' && /session token/.test(error.message);
        });
        assert.equal(state.loginCount, 0);
    });
});

test('an HTTP 401 triggers exactly one fresh login and then fails', async t => {
    await withCamera(t, async (api, state) => {
        state.httpAuthError = true;
        await assert.rejects(api.getPtzConfig(), (error: unknown) => {
            return error instanceof VigiError && error.authLike;
        });
        assert.equal(state.loginCount, 2);
        assert.equal(state.requests.length, 2);
    });
});

test('presets fall back to paged reads when the primary list is empty', async t => {
    await withCamera(t, async (api, state) => {
        state.pagedPresets = true;
        const presets = await api.getPresets();
        assert.equal(presets.length, 34);
        assert.equal(presets[0].name, 'Page 1');
        assert.equal(presets[33].name, 'Last two');
        const pages = state.requests
            .filter(request => request.preset?.get_preset)
            .map(request => request.preset.get_preset.start_id);
        assert.deepEqual(pages, [1, 33, 65]);
    });
});

test('a capability read rejected by a non-auth camera error retries with capability only', async t => {
    await withCamera(t, async (api, state) => {
        state.configFallback = true;
        const config = await api.getPtzConfig();
        assert.equal((config.capability as any).position_pan_range[0], '-1.000000');
        const configReads = state.requests.filter(request => request.method === 'get' && Array.isArray(request.ptz?.name));
        assert.equal(configReads.length, 2);
        assert.deepEqual(configReads[0].ptz.name, ['capability', 'basic_config', 'park_config']);
        assert.deepEqual(configReads[1].ptz.name, ['capability']);
    });
});

test('alternate capability, park-config and status response shapes are accepted', async t => {
    await withCamera(t, async (api, state) => {
        state.alternateConfigShape = true;
        const config = await api.getPtzConfig();
        assert.equal((config.capability as any).position_pan_range[0], '-1.000000');
    });

    await withCamera(t, async (api, state) => {
        state.unwrappedPark = true;
        const park = await api.getParkConfig() as any;
        assert.equal(park.action_mode, 'tour');
        assert.equal(park.park_time, '600');
    });

    await withCamera(t, async (api, state) => {
        state.alternateStatus = true;
        const status = await api.getPtzStatus() as any;
        assert.equal(status.status_pan, 'idle');
    });
});

test('an oversized camera response is a protocol error', async t => {
    await withCamera(t, async (api, state) => {
        state.oversizedResponse = true;
        await assert.rejects(api.getPtzStatus(), (error: unknown) => {
            return error instanceof VigiError && error.kind === 'protocol' && /large/.test(error.message);
        });
    });
});

test('an idempotent absolute move is retried after a lost response', async t => {
    await withCamera(t, async (api, state) => {
        state.delayAuthenticatedMs = 1200;
        await assert.rejects(api.absoluteMove({ pan: 0.1, tilt: 0, zoom: 0, speedPan: 0.5, speedTilt: 0.5, speedZoom: 0.5 }), (error: unknown) => {
            return error instanceof VigiError && error.kind === 'transport';
        });
        assert.equal(state.requests.filter(request => request.ptz?.absolute_move).length, 2);
    }, { requestRetries: 1, readTimeoutMs: 1000 });
});

test('non-numeric preset ids and omitted tour recurrence keep their payload shape', async t => {
    await withCamera(t, async (api, state) => {
        await api.removePreset('door');
        await api.modifyTour(1, 'Name only');
        const remove = state.requests.find(request => request.preset?.remove_preset)?.preset.remove_preset;
        assert.deepEqual(remove.id, ['door']);
        const modify = state.requests.find(request => request.tour?.modify_tour)?.tour.modify_tour;
        assert.deepEqual(modify, { id: 1, name: 'Name only' });
    });
});

test('missing and empty PTZ config responses are structured protocol errors', async t => {
    await withCamera(t, async (api, state) => {
        state.missingPtzConfig = true;
        await assert.rejects(api.getPtzConfig(), (error: unknown) => {
            return error instanceof VigiError && error.kind === 'protocol' && /PTZ configuration/.test(error.message);
        });
    });

    await withCamera(t, async (api, state) => {
        state.emptyPtzConfig = true;
        await assert.rejects(api.getPtzConfig(), (error: unknown) => {
            return error instanceof VigiError && error.kind === 'protocol' && /capability object/.test(error.message);
        });
    });
});

test('a JSON array response is a structured protocol error', async t => {
    await withCamera(t, async (api, state) => {
        state.arrayJson = true;
        await assert.rejects(api.getPtzStatus(), (error: unknown) => {
            return error instanceof VigiError && error.kind === 'protocol' && /non-object JSON/.test(error.message);
        });
    });
});

test('non-2xx JSON object responses are errors instead of successful writes', async t => {
    await withCamera(t, async (api, state) => {
        state.authenticatedStatus = 500;
        await assert.rejects(api.stop(), (error: unknown) =>
            error instanceof VigiError && error.kind === 'transport' && error.status === 500);
    });

    await withCamera(t, async (api, state) => {
        state.authenticatedStatus = 404;
        await assert.rejects(api.setPreset(6, 'New view', true), (error: unknown) =>
            error instanceof VigiError && error.kind === 'protocol' && error.status === 404);
    });
});

test('a non-2xx or non-JSON login response is never posted to the fallback path twice', async t => {
    const cases: { status: number; kind: 'auth' | 'protocol' }[] = [
        { status: 401, kind: 'auth' },
        { status: 403, kind: 'auth' },
        { status: 500, kind: 'protocol' },
        { status: 503, kind: 'protocol' },
        { status: 200, kind: 'protocol' },
    ];
    for (const entry of cases) {
        await withCamera(t, async (api, state) => {
            state.loginFailureStatus = entry.status;
            state.loginFailureHtml = true;
            await assert.rejects(api.getPtzConfig(), (error: unknown) =>
                error instanceof VigiError && error.kind === entry.kind && error.status === entry.status);
            assert.equal(state.loginPosts, 1, `HTTP ${entry.status} must send exactly one login POST`);
        });
    }
});

test('concurrent session expiry triggers exactly one new login', async t => {
    await withCamera(t, async (api, state) => {
        await api.getPtzStatus();
        assert.equal(state.loginCount, 1);
        // Both concurrent requests use the now-expired stok. A re-login gets a
        // new stok; neither failure may discard that fresh session.
        state.rejectStok = state.currentStok;
        const [status, presets] = await Promise.all([api.getPtzStatus(), api.getPresets()]);
        assert.equal((status as any).status_pan, 'idle');
        assert.equal(presets.length, 5);
        assert.equal(state.loginCount, 2);
    });
});

test('gotoHome sends schema-range speeds and omits absent axes', async t => {
    await withCamera(t, async (api, state) => {
        await api.gotoHome({ speedPan: 33, speedTilt: 1, speedZoom: 64 });
        const home = state.requests.find(request => request.ptz?.goto_home_position)?.ptz.goto_home_position;
        assert.equal(home.speed_pan, 33);
        assert.equal(home.speed_tilt, 1);
        assert.equal(home.speed_zoom, 64);

        await api.gotoHome({ speedPan: 33 });
        const last = state.requests.filter(request => request.ptz?.goto_home_position).pop().ptz.goto_home_position;
        assert.equal(last.speed_pan, 33);
        assert.equal('speed_tilt' in last, false);
        assert.equal('speed_zoom' in last, false);
    });
});

test('a flat ptz status object is unwrapped', async t => {
    await withCamera(t, async (api, state) => {
        state.flatStatus = true;
        const status = await api.getPtzStatus() as any;
        assert.equal(status.position_pan, '0.250000');
        assert.equal(status.status_tilt, 'idle');
    });
});

test('-40101 on the mandatory capability read is unsupported', async t => {
    await withCamera(t, async (api, state) => {
        state.ptz40101 = true;
        const controller = new PtzController({
            api,
            console: { log() {}, warn() {}, error() {} },
        });
        t.after(() => controller.dispose());
        const result = await controller.detect();
        assert.equal(result.state, 'unsupported');
        assert.equal(controller.getState(), 'unsupported');
        const configReads = state.requests.filter(request => request.method === 'get' && Array.isArray(request.ptz?.name));
        assert.equal(configReads.length, 2);
    });
});

test('the connect timeout covers a stalled TLS handshake', async t => {
    const net = await import('net');
    const sockets = new Set<import('net').Socket>();
    const server = net.createServer(socket => {
        // Accept TCP but never speak TLS, so `secureConnect` never fires.
        sockets.add(socket);
        socket.on('close', () => sockets.delete(socket));
        socket.on('error', () => sockets.delete(socket));
    });
    await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
    const port = (server.address() as AddressInfo).port;
    const api = new VigiHttpApi({
        host: '127.0.0.1',
        port,
        password: 'secret',
        connectTimeoutMs: 1000,
        readTimeoutMs: 1000,
        writeTimeoutMs: 1000,
        requestRetries: 0,
    });
    t.after(() => {
        api.close();
        for (const socket of sockets)
            socket.destroy();
        server.close();
    });

    const started = Date.now();
    await assert.rejects(api.getPtzConfig(), (error: unknown) =>
        error instanceof VigiError && error.kind === 'transport' && /Could not connect/.test(error.message) && error.sent === false);
    // The write timeout must not preempt the TLS handshake budget.
    assert.ok(Date.now() - started < 3000, 'the connect timeout should fire, not the write timeout');
});
