import {
    VigiDeviceInfo,
    VigiParkConfig,
    VigiPreset,
    VigiTour,
    parseParkConfig,
} from './vigi-types';

// Version 2 adds the connection fingerprint/identity and the park-config load
// state. Version 1 caches cannot be proven to belong to the current camera, so
// they are intentionally dropped instead of reused.
export const detectionCacheVersion = 2;

export interface CachedConnectionIdentity {
    host: string;
    port: number;
    username: string;
}

export interface DetectionCache {
    version: number;
    /** Non-reversible hash of host/port/username/password epoch/password. */
    fingerprint?: string;
    /** Non-secret identity used for an early UI cache check. */
    connection?: CachedConnectionIdentity;
    rawCapability?: unknown;
    presets?: VigiPreset[];
    tours?: VigiTour[];
    parkConfig?: VigiParkConfig;
    parkConfigLoaded?: boolean;
    deviceInfo?: VigiDeviceInfo;
    detectedAt?: number;
    state?: 'ready' | 'unsupported';
}

function object(value: unknown): Record<string, unknown> | undefined {
    if (!value || typeof value !== 'object' || Array.isArray(value))
        return undefined;
    return value as Record<string, unknown>;
}

function string(value: unknown): string | undefined {
    return typeof value === 'string' ? value : undefined;
}

function finiteNumber(value: unknown): number | undefined {
    return typeof value === 'number' && Number.isFinite(value) ? value : undefined;
}

function sanitizePreset(value: unknown): VigiPreset | undefined {
    const preset = object(value);
    if (!preset)
        return undefined;
    const id = string(preset.id);
    const name = string(preset.name);
    if (id === undefined || name === undefined)
        return undefined;
    const result: VigiPreset = { id, name, readOnly: preset.readOnly === true };
    const positionPan = string(preset.positionPan);
    const positionTilt = string(preset.positionTilt);
    const positionZoom = string(preset.positionZoom);
    if (positionPan !== undefined)
        result.positionPan = positionPan;
    if (positionTilt !== undefined)
        result.positionTilt = positionTilt;
    if (positionZoom !== undefined)
        result.positionZoom = positionZoom;
    return result;
}

function sanitizeTour(value: unknown): VigiTour | undefined {
    const tour = object(value);
    if (!tour)
        return undefined;
    const id = finiteNumber(tour.id);
    const name = string(tour.name);
    if (id === undefined || !Number.isInteger(id) || id <= 0 || name === undefined)
        return undefined;
    const result: VigiTour = { id, name };
    const status = string(tour.status);
    const recurringTimes = finiteNumber(tour.recurringTimes);
    const recurringDuration = finiteNumber(tour.recurringDuration);
    const index = finiteNumber(tour.index);
    if (status !== undefined)
        result.status = status;
    if (recurringTimes !== undefined)
        result.recurringTimes = recurringTimes;
    if (recurringDuration !== undefined)
        result.recurringDuration = recurringDuration;
    if (index !== undefined)
        result.index = index;
    return result;
}

function sanitizeDeviceInfo(value: unknown): VigiDeviceInfo | undefined {
    const info = object(value);
    if (!info)
        return undefined;
    const result: VigiDeviceInfo = {};
    for (const key of ['model', 'firmware', 'name', 'manufacturer', 'hardware', 'deviceType'] as const) {
        const value = string(info[key]);
        if (value !== undefined)
            result[key] = value;
    }
    return result;
}

function sanitizeConnection(value: unknown): CachedConnectionIdentity | undefined {
    const connection = object(value);
    if (!connection)
        return undefined;
    const host = string(connection.host);
    const port = finiteNumber(connection.port);
    const username = string(connection.username);
    if (!host || port === undefined || !Number.isInteger(port) || port < 1 || port > 65535 || username === undefined)
        return undefined;
    return { host, port, username };
}

/**
 * The cache stores the parsed camelCase park config. Accept the raw camera
 * snake_case form as well so a cache written from either shape is safe, but
 * require every field: a partial/stale object must not become a loaded park
 * configuration.
 */
function sanitizeParkConfig(value: unknown): VigiParkConfig | undefined {
    const parsed = parseParkConfig(value);
    if (parsed)
        return parsed;

    const config = object(value);
    if (!config || typeof config.enabled !== 'boolean')
        return undefined;
    const parkTime = finiteNumber(config.parkTime);
    const actionId = finiteNumber(config.actionId);
    const actionMode = string(config.actionMode);
    if (parkTime === undefined || actionId === undefined || !actionMode)
        return undefined;
    const result: VigiParkConfig = {
        enabled: config.enabled,
        parkTime,
        actionMode,
        actionId,
        type: string(config.type) || 'id',
    };
    const raw = object(config.raw);
    if (raw)
        result.raw = raw;
    return result;
}

export function sanitizeDetectionCache(value: unknown): DetectionCache | undefined {
    const cache = object(value);
    if (!cache || cache.version !== detectionCacheVersion)
        return undefined;

    const state = cache.state === 'ready' || cache.state === 'unsupported' ? cache.state : undefined;
    if (!state)
        return undefined;

    const detectedAt = finiteNumber(cache.detectedAt);
    const validDetectedAt = detectedAt !== undefined && !Number.isNaN(new Date(detectedAt).getTime())
        ? detectedAt
        : undefined;

    const presets = Array.isArray(cache.presets)
        ? cache.presets.map(sanitizePreset).filter((preset): preset is VigiPreset => !!preset)
        : [];
    const tours = Array.isArray(cache.tours)
        ? cache.tours.map(sanitizeTour).filter((tour): tour is VigiTour => !!tour)
        : [];

    const parkConfig = sanitizeParkConfig(cache.parkConfig);
    return {
        version: detectionCacheVersion,
        fingerprint: string(cache.fingerprint),
        connection: sanitizeConnection(cache.connection),
        rawCapability: object(cache.rawCapability),
        presets,
        tours,
        parkConfig,
        // A load flag without an actual config cannot authorize a safe save.
        parkConfigLoaded: !!parkConfig,
        deviceInfo: sanitizeDeviceInfo(cache.deviceInfo),
        detectedAt: validDetectedAt,
        state,
    };
}
