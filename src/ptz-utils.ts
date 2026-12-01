import { isIPv6 } from 'net';
import { VigiError } from './vigi-error';
import { VigiParkConfig, VigiPtzStatus } from './vigi-types';

export function formatStatus(status: VigiPtzStatus): string {
    const parts: string[] = [];
    const axis = (name: string, position?: string, state?: string) => {
        if (position !== undefined && state)
            parts.push(`${name} ${position} (${state})`);
        else if (position !== undefined)
            parts.push(`${name} ${position}`);
        else if (state)
            parts.push(`${name} ${state}`);
    };
    axis('pan', status.positionPan, status.statusPan);
    axis('tilt', status.positionTilt, status.statusTilt);
    axis('zoom', status.positionZoom, status.statusZoom);
    return parts.join(', ') || 'No status returned';
}

function safeDecode(value: string): string {
    // A malformed escape in one credential field must not discard the host or
    // the other field. Keep the raw value for the malformed part.
    try {
        return decodeURIComponent(value);
    }
    catch {
        return value;
    }
}

function parseMediaUrl(value?: string): { host?: string; protocol?: string; username?: string; password?: string } {
    if (!value)
        return {};
    try {
        const url = new URL(value);
        return {
            host: url.hostname.replace(/^\[|\]$/g, ''),
            protocol: url.protocol,
            username: url.username ? safeDecode(url.username) : undefined,
            password: url.password ? safeDecode(url.password) : undefined,
        };
    }
    catch {
        return {};
    }
}

export function parseRtspUrl(value?: string): { host?: string; username?: string; password?: string } {
    const { host, username, password } = parseMediaUrl(value);
    if (host === undefined)
        return {};
    return { host, username, password };
}


export function splitHostPort(value: string): { host: string; port?: number } {
    const trimmed = value.trim();
    if (/^[a-z][a-z0-9+.-]*:\/\//i.test(trimmed)) {
        try {
            const url = new URL(trimmed);
            const host = url.hostname.replace(/^\[|\]$/g, '');
            const port = url.port ? Number(url.port) : undefined;
            return { host, port: port && Number.isFinite(port) ? port : undefined };
        }
        catch {
            // Fall through to the raw value so detection can report the actual error.
        }
    }
    if (trimmed.startsWith('[')) {
        const end = trimmed.indexOf(']');
        if (end > 0) {
            const host = trimmed.substring(1, end);
            const portText = trimmed.substring(end + 1);
            if (portText.startsWith(':')) {
                const port = Number(portText.substring(1));
                if (Number.isFinite(port) && port > 0)
                    return { host, port };
            }
            return { host };
        }
    }

    const first = trimmed.indexOf(':');
    if (first > 0 && first === trimmed.lastIndexOf(':')) {
        const port = Number(trimmed.substring(first + 1));
        if (Number.isFinite(port) && port > 0)
            return { host: trimmed.substring(0, first), port };
    }

    return { host: trimmed };
}


export function parkSettingsFromConfig(park: VigiParkConfig): {
    parkEnabled: boolean;
    parkTime: number;
    parkMode: string;
    parkActionId: number;
} {
    return {
        parkEnabled: park.enabled,
        parkTime: park.parkTime,
        // Preserve the camera's mode for display. Do not silently coerce an
        // unsupported mode to `preset`; the save path re-reads the current
        // controller and only uses edited fields.
        parkMode: park.actionMode || 'preset',
        parkActionId: park.actionId,
    };
}

/**
 * Parse the dedicated Tour Control id. Only a positive integer is accepted;
 * an empty, zero, negative, fractional or non-numeric value is invalid. This
 * deliberately does not look at the Camera Writes tour selection, which is a
 * separate (write-gated) field and may be hidden.
 */
export function parseTourControlId(value: unknown): number | undefined {
    if (value === undefined || value === null)
        return undefined;
    const text = String(value).trim();
    if (!/^\d+$/.test(text))
        return undefined;
    const id = Number(text);
    return Number.isSafeInteger(id) && id > 0 ? id : undefined;
}

export interface CameraSettingLike {
    key?: string;
    value?: unknown;
}

export interface DetectedCameraConnection {
    host?: string;
    port?: number;
    username?: string;
    password?: string;
}

export interface ConnectionOverrides {
    host?: string;
    username?: string;
    password?: string;
    port?: unknown;
    channel?: unknown;
}

export interface ResolvedConnection {
    host: string;
    port: number;
    username: string;
    password: string;
    channel: number;
}

function settingString(settings: CameraSettingLike[], ...keys: string[]): string | undefined {
    for (const key of keys) {
        const value = settings.find(setting => setting.key === key)?.value;
        if (value === undefined || value === null)
            continue;
        const text = String(value).trim();
        if (text && text !== '********')
            return text;
    }
    return undefined;
}

function normalizeHost(value: string): string {
    if (isIPv6(value)) {
        try {
            // URL parsing canonicalizes IPv6 locally; it does not resolve DNS.
            return new URL(`http://[${value}]/`).hostname;
        }
        catch {
            // Scoped IPv6 literals may be valid for net but not for URL.
        }
    }
    return value.toLowerCase().replace(/\.$/, '');
}

/**
 * Extract the VIGI connection from the mixed camera's settings without letting
 * one malformed field discard the others. RTSP ports are deliberately ignored:
 * port 554 is video, not the HTTPS API.
 */
export function detectCameraConnection(settings: CameraSettingLike[]): DetectedCameraConnection {
    // Try every URL candidate: an unrelated or malformed `url` must not mask
    // a valid `rtspUrl`.
    const urls = settings.find(setting => setting.key === 'urls')?.value;
    const candidates = [
        settingString(settings, 'url'),
        settingString(settings, 'rtspUrl'),
        settingString(settings, 'rtspUrlOverride'),
        ...(Array.isArray(urls)
            ? urls.map(entry => typeof entry === 'string' ? entry.trim() || undefined : undefined)
            : [typeof urls === 'string' ? urls.trim() || undefined : undefined]),
    ];
    const parsedUrls = candidates
        .map(parseMediaUrl)
        .filter((value): value is NonNullable<typeof value> => !!value.host);
    const explicitHost = settingString(settings, 'ip', 'host', 'address');
    // Prefer the video camera over a snapshot/proxy URL. An explicit parent
    // address is authoritative; otherwise conflicting video endpoints cannot
    // safely be paired with unscoped parent username/password settings.
    const streams = parsedUrls.filter(url => url.protocol === 'rtsp:' || url.protocol === 'rtsps:');
    const endpoints = streams.length ? streams : parsedUrls;
    const hostValue = explicitHost || endpoints[0]?.host;

    let host: string | undefined;
    let port: number | undefined;
    if (hostValue) {
        // An IP/address field may legitimately carry a non-standard HTTPS port
        // (for example 192.168.1.50:8443). Preserve it.
        const parsed = splitHostPort(hostValue);
        host = parsed.host || undefined;
        port = parsed.port;
    }

    // Borrow URL credentials only from the selected host, not a snapshot/proxy
    // host. Equivalent IPv6 spellings must compare equal without DNS lookups.
    const normalizedHost = host ? normalizeHost(host) : undefined;
    const parentCredentialsScoped = !!explicitHost
        || (!!normalizedHost && endpoints.every(url => normalizeHost(url.host!) === normalizedHost));
    const explicitUsername = parentCredentialsScoped ? settingString(settings, 'username') : undefined;
    const explicitPassword = parentCredentialsScoped ? settingString(settings, 'password') : undefined;
    let credentials = { username: explicitUsername, password: explicitPassword };
    let selectedPartial = false;
    for (const parsed of parsedUrls) {
        if (!normalizedHost || normalizeHost(parsed.host!) !== normalizedHost)
            continue;
        // An explicit account must not inherit another account's URL password.
        if (explicitUsername && parsed.username && parsed.username !== explicitUsername)
            continue;
        const candidate = {
            username: explicitUsername || parsed.username,
            password: explicitPassword || parsed.password,
        };
        if (candidate.username && candidate.password) {
            // Apply explicit fields before testing completeness: a partial URL
            // plus an explicit field can already be the first complete pair.
            credentials = candidate;
            break;
        }
        if (!selectedPartial && (parsed.username || parsed.password)) {
            // Never combine a username from one URL with a password from
            // another; keep the first partial pair as a pair.
            credentials = candidate;
            selectedPartial = true;
        }
    }

    return {
        host,
        port,
        ...credentials,
    };
}

export function resolveConnectionSettings(
    overrides: ConnectionOverrides,
    detected: DetectedCameraConnection,
): ResolvedConnection {
    const overrideHost = overrides.host?.toString()?.trim() || undefined;
    const rawHost = overrideHost || detected.host;
    if (!rawHost)
        throw new VigiError('The VIGI host is not configured and could not be detected from the mixed camera.', 'config');

    const parsedHost = splitHostPort(rawHost);
    if (!parsedHost.host)
        throw new VigiError('The VIGI host is empty.', 'config');

    const configuredPort = Number(overrides.port);
    // A detected port belongs to the detected host. If the user overrode the
    // host without a port, use the configured port rather than a port that may
    // belong to a different camera.
    const detectedPort = overrideHost ? undefined : detected.port;
    const port = parsedHost.port || detectedPort || (Number.isFinite(configuredPort) && configuredPort > 0 ? configuredPort : 443);
    if (!Number.isInteger(port) || port < 1 || port > 65535)
        throw new VigiError('The VIGI HTTPS port must be an integer between 1 and 65535.', 'config');

    const overrideUsername = overrides.username?.toString()?.trim() || undefined;
    const username = overrideUsername || detected.username || 'admin';

    // Scrypted commonly returns the password setting as a masked placeholder.
    const overridePassword = overrides.password?.toString();
    const password = overridePassword && overridePassword !== '********' ? overridePassword : detected.password;
    if (!password)
        throw new VigiError('The VIGI admin password is not configured and could not be detected from the mixed camera.', 'config');

    const configuredChannel = Number(overrides.channel);
    const channel = Number.isInteger(configuredChannel) ? configuredChannel : 0;
    if (channel < 0 || channel > 256)
        throw new VigiError('The VIGI channel must be between 0 and 256.', 'config');

    return {
        host: parsedHost.host,
        port,
        username,
        password,
        channel,
    };
}
