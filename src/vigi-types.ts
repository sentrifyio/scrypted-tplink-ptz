export type VigiRecord = Record<string, unknown>;

export interface VigiRequestOptions {
    /** Rechecked before every transmission, including retries and auth replays. */
    guard?: () => void;
    /** False forbids creating a session or refreshing an expired token. */
    allowLogin?: boolean;
    /** False allows token refresh, but never repeats a previously rejected login. */
    retryRejectedLogin?: boolean;
}

export interface VigiPtzCapability {
    pan: boolean;
    tilt: boolean;
    zoom: boolean;
    panRange: [number, number];
    tiltRange: [number, number];
    zoomRange?: [number, number];
    speedPanMax: number;
    speedTiltMax: number;
    speedZoomMax: number;
    absolute: boolean;
    relative: boolean;
    continuous: boolean;
    presets: boolean;
    presetMax: number;
    tours: boolean;
    tourMax: number;
    tourSpotsMax: number;
    tourTimesRange: [number, number];
    park: boolean;
    parkModes: string[];
    parkTimeRange: [number, number];
    calibrate: boolean;
    home: boolean;
    homeMode: string;
    scan: boolean;
    pattern: boolean;
    plan: boolean;
    autoTracking: boolean;
    manualTracking: boolean;
    aperture: boolean;
    focus: boolean;
    raw: VigiRecord;
}

export interface VigiPreset {
    id: string;
    name: string;
    readOnly: boolean;
    positionPan?: string;
    positionTilt?: string;
    positionZoom?: string;
}

/**
 * Partial pages may be displayed, but cannot prove that an id is unused.
 * Plain arrays from API implementations retain the complete-list contract.
 */
export type VigiPresetList = VigiPreset[] & { readonly complete?: boolean };

export function incompletePresetList(presets: VigiPreset[]): VigiPresetList {
    return Object.defineProperty(presets, 'complete', { value: false });
}

export interface VigiTour {
    id: number;
    name: string;
    status?: string;
    recurringTimes?: number;
    recurringDuration?: number;
    index?: number;
    raw?: VigiRecord;
}

export interface VigiParkConfig {
    enabled: boolean;
    parkTime: number;
    actionMode: string;
    actionId: number;
    type: string;
    raw?: VigiRecord;
}

export interface VigiPtzStatus {
    positionPan?: string;
    positionTilt?: string;
    positionZoom?: string;
    statusPan?: string;
    statusTilt?: string;
    statusZoom?: string;
}

export interface VigiDeviceInfo {
    model?: string;
    firmware?: string;
    name?: string;
    manufacturer?: string;
    hardware?: string;
    deviceType?: string;
}

export const emptyPtzCapability = (): VigiPtzCapability => ({
    pan: false,
    tilt: false,
    zoom: false,
    panRange: [-1, 1],
    tiltRange: [-1, 1],
    speedPanMax: 1,
    speedTiltMax: 1,
    speedZoomMax: 1,
    absolute: false,
    relative: false,
    continuous: false,
    presets: false,
    presetMax: 0,
    tours: false,
    tourMax: 0,
    tourSpotsMax: 0,
    tourTimesRange: [1, 100],
    park: false,
    parkModes: [],
    parkTimeRange: [5, 720],
    calibrate: false,
    home: false,
    homeMode: 'none',
    scan: false,
    pattern: false,
    plan: false,
    autoTracking: false,
    manualTracking: false,
    aperture: false,
    focus: false,
    raw: {},
});

function record(value: unknown): VigiRecord {
    return value && typeof value === 'object' && !Array.isArray(value)
        ? value as VigiRecord
        : {};
}

function array(value: unknown): unknown[] {
    if (Array.isArray(value))
        return value;
    if (value === undefined || value === null)
        return [];
    return [value];
}

function stringValue(value: unknown): string | undefined {
    if (typeof value === 'string')
        return value;
    if (typeof value === 'number' || typeof value === 'boolean')
        return String(value);
    return undefined;
}

function positionString(value: unknown): string | undefined {
    const text = stringValue(value);
    // An empty string is not a position of zero. Report it as unavailable so
    // an absolute move that needs to hold the current position is refused
    // instead of silently recentering the camera.
    return text !== undefined && text.trim() !== '' ? text : undefined;
}

function numberValue(value: unknown, fallback: number): number {
    if (typeof value === 'number' && Number.isFinite(value))
        return value;
    if (typeof value === 'string') {
        const parsed = Number(value);
        if (Number.isFinite(parsed))
            return parsed;
    }
    return fallback;
}

function booleanValue(value: unknown, fallback = false): boolean {
    if (typeof value === 'boolean')
        return value;
    if (typeof value === 'number')
        return value !== 0;
    if (typeof value === 'string') {
        const normalized = value.trim().toLowerCase();
        if (normalized === '1' || normalized === 'true' || normalized === 'on' || normalized === 'yes')
            return true;
        if (normalized === '0' || normalized === 'false' || normalized === 'off' || normalized === 'no' || normalized === '')
            return false;
    }
    return fallback;
}

function rangeValue(value: unknown, fallback: [number, number]): [number, number] {
    const values = array(value);
    if (values.length >= 2) {
        const minimum = numberValue(values[0], NaN);
        const maximum = numberValue(values[1], NaN);
        if (Number.isFinite(minimum) && Number.isFinite(maximum))
            return [minimum, maximum];
    }
    return fallback;
}

function optionalRange(value: unknown): [number, number] | undefined {
    if (value === undefined || value === null)
        return undefined;
    const values = array(value);
    if (values.length < 2)
        return undefined;
    const minimum = numberValue(values[0], NaN);
    const maximum = numberValue(values[1], NaN);
    if (!Number.isFinite(minimum) || !Number.isFinite(maximum))
        return undefined;
    return [minimum, maximum];
}

function stringArray(value: unknown): string[] {
    return array(value)
        .map(entry => stringValue(entry))
        .filter((entry): entry is string => !!entry);
}

export function decodeVigiName(value: string): string {
    // The camera uses percent-encoding for spaces and special characters.
    // A literal '+' is a valid name character; only '%2B' means a plus.
    try {
        return decodeURIComponent(value);
    }
    catch {
        return value;
    }
}

export function formatFloat(value: number): string {
    return value.toFixed(6);
}

export function clamp(value: number, minimum: number, maximum: number): number {
    if (!Number.isFinite(value))
        return minimum;
    if (maximum < minimum)
        return minimum;
    return Math.min(maximum, Math.max(minimum, value));
}

export function parseCapability(rawValue: unknown): VigiPtzCapability {
    const raw = record(rawValue);
    const panRange = rangeValue(raw.position_pan_range, [-1, 1]);
    const tiltRange = rangeValue(raw.position_tilt_range, [-1, 1]);
    const zoomRange = optionalRange(raw.position_zoom_range);

    const absolute = booleanValue(raw.absolute_move_supported);
    const relative = booleanValue(raw.relative_move_supported);
    const continuous = booleanValue(raw.continuous_move_supported);
    const movementFlag = absolute || relative || continuous;

    // The verified VIGI firmware returns explicit pan/tilt ranges. Use them
    // first so a zoom-only camera with movement flags set is not mistaken for
    // a pan/tilt camera. A range that is present but malformed (`[]`, "bad",
    // null entries) must not advertise an axis. The flag fallback only applies
    // when the camera omitted the range keys entirely.
    const rawPanRange = raw.position_pan_range;
    const rawTiltRange = raw.position_tilt_range;
    const parsedPanRange = optionalRange(rawPanRange);
    const parsedTiltRange = optionalRange(rawTiltRange);
    const panRangePresent = rawPanRange !== undefined && rawPanRange !== null;
    const tiltRangePresent = rawTiltRange !== undefined && rawTiltRange !== null;
    const pan = parsedPanRange !== undefined
        || (!panRangePresent && !zoomRange && movementFlag);
    const tilt = parsedTiltRange !== undefined
        || (!tiltRangePresent && !zoomRange && movementFlag);
    const zoom = !!zoomRange
        && (zoomRange[0] !== 0 || zoomRange[1] !== 0)
        && numberValue(raw.speed_zoom_max, 1) > 0;

    const presetMax = Math.max(0, Math.round(numberValue(raw.preset_number_max, 0)));
    const tourMax = Math.max(0, Math.round(numberValue(raw.tour_number_max, 0)));
    const tourSpotsMax = Math.max(0, Math.round(numberValue(raw.tour_spots_number_max, 0)));
    const parkTimeRange = rangeValue(raw.park_time_range, [5, 720]);
    const homeMode = stringValue(raw.home_position_mode) || 'none';

    return {
        pan,
        tilt,
        zoom,
        panRange,
        tiltRange,
        zoomRange,
        speedPanMax: Math.max(0, numberValue(raw.speed_pan_max, 1)),
        speedTiltMax: Math.max(0, numberValue(raw.speed_tilt_max, 1)),
        speedZoomMax: Math.max(0, numberValue(raw.speed_zoom_max, 1)),
        absolute,
        relative,
        continuous,
        presets: booleanValue(raw.preset_supported),
        presetMax,
        tours: booleanValue(raw.tour_supported),
        tourMax,
        tourSpotsMax,
        tourTimesRange: rangeValue(raw.tour_recurring_times_range, [1, 100]),
        park: booleanValue(raw.park_supported),
        parkModes: stringArray(raw.park_support_mode_list),
        parkTimeRange,
        calibrate: booleanValue(raw.calibrate_supported),
        home: homeMode !== 'none',
        homeMode,
        scan: booleanValue(raw.scan_supported),
        pattern: booleanValue(raw.pattern_supported),
        plan: booleanValue(raw.plan_supported),
        autoTracking: booleanValue(raw.auto_tracking_supported),
        manualTracking: booleanValue(raw.manual_tracking_supported),
        aperture: booleanValue(raw.aperture_supported),
        focus: booleanValue(raw.focus_supported),
        raw,
    };
}

function presetContainer(rawValue: unknown): VigiRecord {
    const raw = record(rawValue);
    const nested = record(raw.preset);
    if (nested.id !== undefined || nested.name !== undefined)
        return nested;
    return raw;
}

function sortPresets(presets: VigiPreset[]): VigiPreset[] {
    return presets.sort((a, b) => {
        const an = Number(a.id);
        const bn = Number(b.id);
        if (Number.isFinite(an) && Number.isFinite(bn))
            return an - bn;
        return a.id.localeCompare(b.id);
    });
}

function parsePresetObject(entry: unknown): VigiPreset | undefined {
    const obj = record(entry);
    // Treat an empty id as absent so a firmware object that carries both keys
    // can still fall back to preset_id. Trim the id consistently with the
    // parallel-array path.
    const id = stringValue(obj.id)?.trim() || stringValue(obj.preset_id)?.trim();
    if (!id)
        return undefined;
    const rawName = stringValue(obj.name) || '';
    return {
        id,
        name: rawName ? decodeVigiName(rawName) : `Preset ${id}`,
        readOnly: booleanValue(obj.read_only ?? obj.readOnly),
        positionPan: stringValue(obj.position_pan ?? obj.positionPan),
        positionTilt: stringValue(obj.position_tilt ?? obj.positionTilt),
        positionZoom: stringValue(obj.position_zoom ?? obj.positionZoom),
    };
}

/** Unlike the tolerant parser, this distinguishes a real list from bad JSON. */
export function isPresetListPayload(rawValue: unknown): boolean {
    if (Array.isArray(rawValue))
        return rawValue.every(entry => parsePresetObject(entry) !== undefined);
    const outer = record(rawValue);
    if (Array.isArray(outer.preset))
        return isPresetListPayload(outer.preset);
    const raw = presetContainer(rawValue);
    return raw.id !== undefined && raw.id !== null
        && array(raw.id).every(id => !!stringValue(id)?.trim());
}

export function parsePresets(rawValue: unknown): VigiPreset[] {
    // Some firmware returns an array of preset objects (bare or wrapped in
    // `preset`) instead of the parallel arrays used by the verified C540-W.
    const outer = record(rawValue);
    const entries = Array.isArray(rawValue)
        ? rawValue as unknown[]
        : Array.isArray(outer.preset)
            ? outer.preset as unknown[]
            : undefined;
    if (entries) {
        const presets = new Map<string, VigiPreset>();
        for (const entry of entries) {
            const parsed = parsePresetObject(entry);
            if (parsed)
                presets.set(parsed.id, parsed);
        }
        return sortPresets([...presets.values()]);
    }

    const raw = presetContainer(rawValue);
    const ids = array(raw.id);
    if (!ids.length)
        return [];

    const names = array(raw.name);
    const readOnly = array(raw.read_only);
    const positionPan = array(raw.position_pan);
    const positionTilt = array(raw.position_tilt);
    const positionZoom = array(raw.position_zoom);
    const presets = new Map<string, VigiPreset>();

    for (let index = 0; index < ids.length; index++) {
        const idValue = stringValue(ids[index])?.trim();
        if (!idValue)
            continue;
        const id = idValue;
        const rawName = stringValue(names[index]) || '';
        presets.set(id, {
            id,
            name: rawName ? decodeVigiName(rawName) : `Preset ${id}`,
            readOnly: booleanValue(readOnly[index]),
            positionPan: stringValue(positionPan[index]),
            positionTilt: stringValue(positionTilt[index]),
            positionZoom: stringValue(positionZoom[index]),
        });
    }

    return sortPresets([...presets.values()]);
}

function collectTourObjects(value: unknown, output: VigiRecord[]): void {
    if (Array.isArray(value)) {
        for (const entry of value) {
            if (entry && typeof entry === 'object' && !Array.isArray(entry)) {
                const object = entry as VigiRecord;
                const isContainer = Object.keys(object).some(key =>
                    /^tour_\d+$/.test(key) || key === 'tour' || key === 'tours');
                if (!isContainer) {
                    // Some firmware returns an array of tour objects directly
                    // instead of wrapping each one in a `tour_<id>` key.
                    output.push(object);
                    continue;
                }
            }
            collectTourObjects(entry, output);
        }
        return;
    }

    if (!value || typeof value !== 'object')
        return;

    for (const [key, entry] of Object.entries(value as VigiRecord)) {
        if (/^tour_\d+$/.test(key) && entry && typeof entry === 'object' && !Array.isArray(entry)) {
            output.push({ __id: key.substring(5), ...record(entry) });
            continue;
        }

        if ((key === 'tour' || key === 'tours') && entry)
            collectTourObjects(entry, output);
    }
}

export function parseTours(rawValue: unknown): VigiTour[] {
    const raw = record(rawValue);
    const objects: VigiRecord[] = [];
    collectTourObjects(Array.isArray(rawValue) ? rawValue : raw.tour ?? raw, objects);

    const tours = new Map<number, VigiTour>();
    for (const object of objects) {
        const rawId = stringValue(object.__id) ?? stringValue(object.id);
        let id = rawId === undefined ? NaN : Number(rawId);
        if (!Number.isFinite(id)) {
            // The camera's `index` is zero-based for tour_<n> entries. Only use
            // it as a fallback when there is no explicit id.
            const index = numberValue(object.index, NaN);
            id = Number.isFinite(index) ? index + 1 : NaN;
        }
        if (!Number.isFinite(id) || id <= 0)
            continue;

        const rawName = stringValue(object.name) || '';
        const recurringTimes = numberValue(object.recurring_times, NaN);
        const recurringDuration = numberValue(object.recurring_duration, NaN);
        const parsedIndex = numberValue(object.index, NaN);
        tours.set(id, {
            id,
            name: rawName ? decodeVigiName(rawName) : `Tour ${id}`,
            status: stringValue(object.status),
            recurringTimes: Number.isFinite(recurringTimes) ? recurringTimes : undefined,
            recurringDuration: Number.isFinite(recurringDuration) ? recurringDuration : undefined,
            index: Number.isFinite(parsedIndex) ? parsedIndex : undefined,
            raw: object,
        });
    }

    return [...tours.values()].sort((a, b) => a.id - b.id);
}

export function parseParkConfig(rawValue: unknown): VigiParkConfig | undefined {
    const outer = record(rawValue);
    let raw: VigiRecord;
    if (Object.prototype.hasOwnProperty.call(outer, 'park_config')) {
        // A wrapped config must contain a real object. A null, string or empty
        // wrapper is not a valid camera configuration and must not turn into
        // synthetic defaults that could later be saved back.
        const nested = outer.park_config !== null
            && typeof outer.park_config === 'object'
            && !Array.isArray(outer.park_config)
            ? outer.park_config as VigiRecord
            : undefined;
        if (!nested || !Object.keys(nested).length)
            return undefined;
        raw = nested;
    }
    else {
        raw = outer;
    }

    if (!Object.keys(raw).length)
        return undefined;

    // A park configuration is valid only when every schema field is present.
    // A full PTZ object, a partial `{enabled:'1'}` or an unrelated object must
    // stay "not loaded" instead of becoming plugin defaults that a later save
    // could write to the camera.
    const present = (...keys: string[]) => keys.every(key =>
        Object.prototype.hasOwnProperty.call(raw, key)
        && raw[key] !== undefined
        && raw[key] !== null
        && stringValue(raw[key])?.trim() !== '');
    if (!present('enabled', 'park_time', 'action_mode', 'action_id'))
        return undefined;

    const parkTime = numberValue(raw.park_time, NaN);
    const actionId = numberValue(raw.action_id, NaN);
    const actionMode = stringValue(raw.action_mode)?.trim();
    if (!Number.isFinite(parkTime) || !Number.isFinite(actionId) || !actionMode)
        return undefined;

    return {
        enabled: booleanValue(raw.enabled),
        parkTime,
        actionMode,
        actionId,
        type: stringValue(raw.type) || 'id',
        raw,
    };
}

export function parsePtzStatus(rawValue: unknown): VigiPtzStatus {
    const outer = record(rawValue);
    const ptz = record(outer.ptz);
    const flatPtz = Object.keys(ptz).length && (
        ptz.position_pan !== undefined
        || ptz.position_tilt !== undefined
        || ptz.position_zoom !== undefined
        || ptz.status_pan !== undefined
        || ptz.status_tilt !== undefined
        || ptz.status_zoom !== undefined
        || ptz.status !== undefined
    )
        ? ptz
        : undefined;
    const base = flatPtz ?? outer;
    const nestedStatus = record(base.status);
    const raw = Object.keys(nestedStatus).length ? nestedStatus : base;

    return {
        positionPan: positionString(raw.position_pan),
        positionTilt: positionString(raw.position_tilt),
        positionZoom: positionString(raw.position_zoom),
        statusPan: stringValue(raw.status_pan),
        statusTilt: stringValue(raw.status_tilt),
        statusZoom: stringValue(raw.status_zoom),
    };
}

export function parseDeviceInfo(rawValue: unknown): VigiDeviceInfo {
    const outer = record(rawValue);
    let raw = record(outer.basic_info);
    if (!Object.keys(raw).length)
        raw = record(outer.device_info);
    if (Object.keys(record(raw.basic_info)).length)
        raw = record(raw.basic_info);
    if (!Object.keys(raw).length)
        raw = outer;

    const decode = (value: unknown) => {
        const string = stringValue(value);
        return string ? decodeVigiName(string) : undefined;
    };

    return {
        model: decode(raw.device_model),
        firmware: decode(raw.sw_version),
        name: decode(raw.device_name) || decode(raw.device_alias),
        manufacturer: decode(raw.manufacturer_name),
        hardware: decode(raw.hw_version),
        deviceType: decode(raw.device_type),
    };
}
