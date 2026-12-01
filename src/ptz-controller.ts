import { VigiActionCancelledError, VigiError, VigiErrorKind, describeVigiError } from './vigi-error';
import {
    VigiDeviceInfo,
    VigiParkConfig,
    VigiPreset,
    VigiPresetList,
    VigiPtzCapability,
    VigiPtzStatus,
    VigiRequestOptions,
    VigiTour,
    clamp,
    emptyPtzCapability,
    parseCapability,
    parseDeviceInfo,
    parseParkConfig,
    parsePtzStatus,
    parseTours,
} from './vigi-types';

export type PtzProfile = 'auto' | 'c540w' | 'pan-tilt' | 'disabled' | 'custom';

export interface PtzFeatureToggles {
    pan?: boolean;
    tilt?: boolean;
    zoom?: boolean;
    presets?: boolean;
    tours?: boolean;
    park?: boolean;
    calibration?: boolean;
    home?: boolean;
    absolute?: boolean;
    relative?: boolean;
    continuous?: boolean;
}

export type PtzMovement = 'Absolute' | 'Relative' | 'Continuous' | 'Preset' | 'Home';

// Structurally compatible with Scrypted's PanTiltZoomCommand, but kept here so
// the controller can be unit tested without loading the Scrypted runtime.
export interface PtzCommand {
    movement?: PtzMovement | string;
    pan?: number;
    tilt?: number;
    zoom?: number;
    speed?: {
        pan?: number;
        tilt?: number;
        zoom?: number;
    };
    timeout?: number;
    preset?: string;
}

/** Only explicit zero/omitted axes in relative/continuous mode mean release. */
export function isPtzStopCommand(command: PtzCommand): boolean {
    const movement = command.movement || 'Relative';
    return (movement === 'Relative' || movement === 'Continuous')
        && [command.pan, command.tilt, command.zoom].every(value => value === undefined || value === 0)
        && [command.speed?.pan, command.speed?.tilt, command.speed?.zoom, command.timeout]
            .every(value => value === undefined || Number.isFinite(value));
}

export interface PtzConsole {
    log(...args: any[]): void;
    warn(...args: any[]): void;
    error(...args: any[]): void;
}

export interface VigiPtzApi {
    getPtzConfig(): Promise<{ capability?: unknown; basic_config?: unknown; park_config?: unknown }>;
    /** Separate optional park-config read when the combined PTZ read omits it. */
    getParkConfig(): Promise<unknown>;
    getPresets(presetMax?: number): Promise<VigiPresetList>;
    getTours(): Promise<unknown>;
    getPtzStatus(): Promise<unknown>;
    getDeviceInfo(): Promise<unknown>;
    absoluteMove(move: {
        pan: number;
        tilt: number;
        zoom: number;
        speedPan: number;
        speedTilt: number;
        speedZoom: number;
    }, options?: VigiRequestOptions): Promise<void>;
    relativeMove(move: {
        pan: number;
        tilt: number;
        zoom: number;
        speedPan: number;
        speedTilt: number;
        speedZoom: number;
    }, options?: VigiRequestOptions): Promise<void>;
    continuousMove(move: {
        pan: number;
        tilt: number;
        zoom: number;
        timeout: number;
    }, options?: VigiRequestOptions): Promise<void>;
    stop(options?: VigiRequestOptions): Promise<void>;
    gotoHome(move: {
        speedPan?: number;
        speedTilt?: number;
        speedZoom?: number;
    }, options?: VigiRequestOptions): Promise<void>;
    gotoPreset(id: string, options?: VigiRequestOptions): Promise<void>;
    setPreset(id: number, name: string, savePtz: boolean, options?: VigiRequestOptions): Promise<void>;
    removePreset(id: string, options?: VigiRequestOptions): Promise<void>;
    operateTour(id: number, action: 'start' | 'stop' | 'pause', options?: VigiRequestOptions): Promise<void>;
    modifyTour(id: number, name: string, recurringTimes?: number, recurringDuration?: number, options?: VigiRequestOptions): Promise<void>;
    setParkConfig(config: VigiParkConfig, options?: VigiRequestOptions): Promise<void>;
    quickPark(options?: VigiRequestOptions): Promise<void>;
    calibrate(options?: VigiRequestOptions): Promise<void>;
}

export interface PtzControllerOptions {
    api: VigiPtzApi;
    profile?: PtzProfile;
    toggles?: PtzFeatureToggles;
    defaultSpeed?: number;
    continuousTimeoutMs?: number;
    stopGraceMs?: number;
    invertPan?: boolean;
    invertTilt?: boolean;
    homePreset?: string;
    console?: PtzConsole;
}

export type PtzDetectionState = 'unknown' | 'detecting' | 'ready' | 'unsupported' | 'error';

export interface PtzDetectionResult {
    state: 'ready' | 'unsupported' | 'error';
    capability?: VigiPtzCapability;
    presets?: VigiPreset[];
    tours?: VigiTour[];
    parkConfig?: VigiParkConfig;
    deviceInfo?: VigiDeviceInfo;
    status?: VigiPtzStatus;
    error?: string;
    errorCode?: number;
    errorKind?: VigiErrorKind;
}

export function applyProfile(
    raw: VigiPtzCapability,
    profile: PtzProfile,
    toggles: PtzFeatureToggles = {},
): VigiPtzCapability {
    if (profile === 'disabled') {
        return {
            ...emptyPtzCapability(),
            raw: raw.raw,
        };
    }

    const capability: VigiPtzCapability = {
        ...raw,
        panRange: [...raw.panRange] as [number, number],
        tiltRange: [...raw.tiltRange] as [number, number],
        zoomRange: raw.zoomRange ? [...raw.zoomRange] as [number, number] : undefined,
        parkModes: [...raw.parkModes],
        parkTimeRange: [...raw.parkTimeRange] as [number, number],
    };

    const disable = (key: 'zoom' | 'home' | 'scan' | 'pattern' | 'plan' | 'autoTracking' | 'manualTracking' | 'aperture' | 'focus') => {
        capability[key] = false;
    };

    if (profile === 'c540w') {
        disable('zoom');
        disable('home');
        disable('scan');
        disable('pattern');
        disable('plan');
        disable('autoTracking');
        disable('manualTracking');
        disable('aperture');
        disable('focus');
        return capability;
    }

    if (profile === 'pan-tilt') {
        capability.presets = false;
        capability.tours = false;
        capability.park = false;
        capability.calibrate = false;
        disable('zoom');
        disable('home');
        disable('scan');
        disable('pattern');
        disable('plan');
        disable('autoTracking');
        disable('manualTracking');
        disable('aperture');
        disable('focus');
        return capability;
    }

    if (profile === 'custom') {
        capability.pan = raw.pan && (toggles.pan ?? true);
        capability.tilt = raw.tilt && (toggles.tilt ?? true);
        capability.zoom = raw.zoom && (toggles.zoom ?? true);
        capability.presets = raw.presets && (toggles.presets ?? true);
        capability.tours = raw.tours && (toggles.tours ?? true);
        capability.park = raw.park && (toggles.park ?? true);
        capability.calibrate = raw.calibrate && (toggles.calibration ?? true);
        capability.home = raw.home && (toggles.home ?? true);
        capability.absolute = raw.absolute && (toggles.absolute ?? true);
        capability.relative = raw.relative && (toggles.relative ?? true);
        capability.continuous = raw.continuous && (toggles.continuous ?? true);

        // A dependent feature cannot move anything when every movement axis is
        // disabled. Do not advertise presets/tours/park/home/calibration in
        // that state; otherwise the controls appear and every use fails.
        if (!capability.pan && !capability.tilt && !capability.zoom) {
            capability.absolute = false;
            capability.relative = false;
            capability.continuous = false;
            capability.presets = false;
            capability.tours = false;
            capability.park = false;
            capability.calibrate = false;
            capability.home = false;
        }
        return capability;
    }

    return capability;
}

function inferredMovement(capability: VigiPtzCapability): boolean {
    return capability.absolute || capability.relative || capability.continuous;
}

export class PtzController {
    private readonly api: VigiPtzApi;
    private readonly console?: PtzConsole;
    private profile: PtzProfile;
    private toggles: PtzFeatureToggles;
    private defaultSpeed: number;
    private continuousTimeoutMs: number;
    private stopGraceMs: number;
    private invertPan: boolean;
    private invertTilt: boolean;
    private homePreset?: string;

    private rawCapability?: VigiPtzCapability;
    private effectiveCapability: VigiPtzCapability = emptyPtzCapability();
    private presets: VigiPreset[] = [];
    private presetsLoadedAt?: number;
    private presetListComplete = false;
    /** A successful write changed the local list even if a full read failed. */
    private presetListMutated = false;
    private tours: VigiTour[] = [];
    private toursLoadedAt?: number;
    private parkConfig?: VigiParkConfig;
    private parkConfigLoaded = false;
    private status?: VigiPtzStatus;
    private deviceInfo?: VigiDeviceInfo;
    private optionalErrors: string[] = [];

    private detectionState: PtzDetectionState = 'unknown';
    private detectionPromise?: Promise<PtzDetectionResult>;
    private lastDetectionAt?: number;
    private lastError?: string;
    private lastErrorKind?: VigiErrorKind;
    private stopTimer?: ReturnType<typeof setTimeout>;
    private stopWatchdogToken?: object;
    private stopWatchdogDeadline?: number;
    /** Incremented whenever a new movement supersedes an older one. */
    private movementGeneration = 0;
    /** Explicit stops invalidate queued movements, but not configuration writes. */
    private pendingMovementGeneration = 0;
    private policyGeneration = 0;
    private readonly tourStartGenerations = new Map<number, number>();
    private readonly safetyStops = new Set<Promise<void>>();
    private commandQueue: Promise<void> = Promise.resolve();
    private disposed = false;

    constructor(options: PtzControllerOptions) {
        this.api = options.api;
        this.console = options.console;
        this.profile = options.profile || 'auto';
        this.toggles = options.toggles || {};
        this.defaultSpeed = clamp(options.defaultSpeed ?? 0.5, 0, 1);
        this.continuousTimeoutMs = Math.max(100, Math.round(options.continuousTimeoutMs ?? 2_000));
        this.stopGraceMs = Math.max(0, Math.round(options.stopGraceMs ?? 100));
        this.invertPan = !!options.invertPan;
        this.invertTilt = !!options.invertTilt;
        this.homePreset = options.homePreset;
    }

    getState(): PtzDetectionState {
        return this.detectionState;
    }

    getLastError(): string | undefined {
        return this.lastError;
    }

    getLastDetectionAt(): number | undefined {
        return this.lastDetectionAt;
    }

    getRawCapability(): VigiPtzCapability | undefined {
        return this.rawCapability;
    }

    getCapability(): VigiPtzCapability {
        return this.effectiveCapability;
    }

    getPresets(): VigiPreset[] {
        return this.presets;
    }

    isPresetListKnown(): boolean {
        return this.presetsLoadedAt !== undefined;
    }

    wasPresetListMutated(): boolean {
        return this.presetListMutated;
    }

    getTours(): VigiTour[] {
        return this.tours;
    }

    isTourListKnown(): boolean {
        return this.toursLoadedAt !== undefined;
    }

    getParkConfig(): VigiParkConfig | undefined {
        return this.parkConfig;
    }

    isParkConfigLoaded(): boolean {
        return this.parkConfigLoaded;
    }

    getStatus(): VigiPtzStatus | undefined {
        return this.status;
    }

    getDeviceInfo(): VigiDeviceInfo | undefined {
        return this.deviceInfo;
    }

    getOptionalErrors(): string[] {
        return this.optionalErrors;
    }

    getScryptedCapabilities() {
        const capability = this.effectiveCapability;
        const presets: Record<string, string> = {};
        if (capability.presets) {
            for (const preset of this.presets)
                presets[preset.id] = preset.name;
        }
        return {
            pan: capability.pan,
            tilt: capability.tilt,
            zoom: capability.zoom,
            presets,
        };
    }

    setProfile(profile: PtzProfile): void {
        this.policyGeneration++;
        const hadMovement = this.hasEffectiveMovement();
        this.profile = profile;
        this.recomputeCapability();
        this.stopWhenMovementDisabled(hadMovement);
    }

    setToggles(toggles: PtzFeatureToggles): void {
        this.policyGeneration++;
        const hadMovement = this.hasEffectiveMovement();
        this.toggles = toggles;
        this.recomputeCapability();
        this.stopWhenMovementDisabled(hadMovement);
    }

    setOptions(options: {
        profile?: PtzProfile;
        toggles?: PtzFeatureToggles;
        defaultSpeed?: number;
        continuousTimeoutMs?: number;
        stopGraceMs?: number;
        invertPan?: boolean;
        invertTilt?: boolean;
        homePreset?: string;
    }): void {
        this.policyGeneration++;
        const hadMovement = this.hasEffectiveMovement();
        if (options.profile !== undefined)
            this.profile = options.profile;
        if (options.toggles !== undefined)
            this.toggles = options.toggles;
        if (options.defaultSpeed !== undefined)
            this.defaultSpeed = clamp(options.defaultSpeed, 0, 1);
        if (options.continuousTimeoutMs !== undefined)
            this.continuousTimeoutMs = Math.max(100, Math.round(options.continuousTimeoutMs));
        if (options.stopGraceMs !== undefined)
            this.stopGraceMs = Math.max(0, Math.round(options.stopGraceMs));
        if (options.invertPan !== undefined)
            this.invertPan = options.invertPan;
        if (options.invertTilt !== undefined)
            this.invertTilt = options.invertTilt;
        if (options.homePreset !== undefined)
            this.homePreset = options.homePreset || undefined;
        this.recomputeCapability();
        this.stopWhenMovementDisabled(hadMovement);
    }

    private hasEffectiveMovement(): boolean {
        const capability = this.effectiveCapability;
        return capability.pan || capability.tilt || capability.zoom;
    }

    /**
     * When the selected profile/toggles remove every movement axis, an active
     * continuous move, tour or calibration could otherwise keep moving with
     * no visible control to stop it. Send a best-effort stop. This bypasses
     * the command queue because the settings change is synchronous and the
     * camera may already be moving.
     */
    private stopWhenMovementDisabled(hadMovement: boolean): void {
        if (!hadMovement || this.disposed || this.hasEffectiveMovement())
            return;
        void this.forceStop({ retryRejectedLogin: false }).catch(() => {
            // Best-effort safety stop; the camera-side timeout remains the
            // final fallback if the network is down.
        });
    }

    private recomputeCapability(): void {
        if (this.rawCapability && this.detectionState !== 'unsupported')
            this.effectiveCapability = applyProfile(this.rawCapability, this.profile, this.toggles);
        else
            this.effectiveCapability = emptyPtzCapability();
    }

    detect(): Promise<PtzDetectionResult> {
        if (this.disposed)
            return Promise.resolve({ state: 'error', error: 'The PTZ controller has been disposed.' });
        if (this.detectionPromise)
            return this.detectionPromise;

        this.detectionState = 'detecting';
        this.lastError = undefined;
        this.lastErrorKind = undefined;
        this.optionalErrors = [];

        this.detectionPromise = this.runDetection()
            .catch(error => this.handleDetectionError(error))
            .finally(() => {
                this.detectionPromise = undefined;
            });
        return this.detectionPromise;
    }

    private setDetectionFailure(state: 'unsupported' | 'error', error: unknown): PtzDetectionResult {
        const message = describeVigiError(error);
        const code = error instanceof VigiError ? error.code : undefined;
        this.detectionState = state;
        this.lastError = message;
        this.lastErrorKind = error instanceof VigiError ? (error.authLike ? 'auth' : error.kind) : undefined;
        this.lastDetectionAt = Date.now();
        if (state === 'unsupported' || !this.rawCapability) {
            this.rawCapability = undefined;
            this.effectiveCapability = emptyPtzCapability();
        }
        if (state === 'unsupported') {
            this.presets = [];
            this.presetsLoadedAt = undefined;
            this.presetListComplete = false;
            this.tours = [];
            this.toursLoadedAt = undefined;
            this.parkConfig = undefined;
            this.parkConfigLoaded = false;
        }
        return {
            state,
            capability: this.effectiveCapability,
            presets: this.presets,
            tours: this.tours,
            parkConfig: this.parkConfig,
            deviceInfo: this.deviceInfo,
            status: this.status,
            error: message,
            errorCode: code,
            errorKind: this.lastErrorKind,
        };
    }

    private handleDetectionError(error: unknown): PtzDetectionResult {
        const code = error instanceof VigiError ? error.code : undefined;
        // -40106 (C340-W `ptz`) and -40101 (mandatory `ptz` command rejected)
        // both mean the camera model has no usable PTZ surface. A command-time
        // -40101 on a PTZ-capable camera is handled separately and stays a
        // non-fatal command error.
        if (code === -40106 || code === -40101 || error instanceof VigiError && error.kind === 'unsupported')
            return this.setDetectionFailure('unsupported', error);
        return this.setDetectionFailure('error', error);
    }

    private async runDetection(): Promise<PtzDetectionResult> {
        // Read the model first so a fixed camera (C340-W) can still report its
        // identity when the PTZ capability query returns -40106.
        try {
            this.deviceInfo = parseDeviceInfo(await this.api.getDeviceInfo());
        }
        catch (error) {
            this.optionalErrors.push(`device info: ${describeVigiError(error)}`);
            // A rejected login, unreachable camera or non-VIGI response must
            // stop here. Continuing would repeat the same failed connection or
            // consume another password attempt.
            if (error instanceof VigiError && (
                error.kind === 'auth'
                || error.kind === 'transport'
                || error.kind === 'protocol'
                || error.kind === 'config'
                || error.authLike
            ))
                return this.setDetectionFailure('error', error);
        }

        const config = await this.api.getPtzConfig();
        if (!config.capability)
            throw new VigiError('The camera did not return a PTZ capability object.', 'protocol');

        const raw = parseCapability(config.capability);
        this.rawCapability = raw;

        if (!raw.pan && !raw.tilt && !raw.zoom) {
            this.effectiveCapability = emptyPtzCapability();
            this.presets = [];
            this.tours = [];
            this.parkConfig = undefined;
            return this.setDetectionFailure(
                'unsupported',
                new VigiError('The camera reports no pan, tilt or zoom capability.', 'unsupported'),
            );
        }

        this.effectiveCapability = applyProfile(raw, this.profile, this.toggles);

        if (raw.presets) {
            const previous = this.presets;
            try {
                const presets = await this.api.getPresets(raw.presetMax || 300);
                this.presets = presets;
                this.presetListComplete = presets.complete !== false;
                this.presetsLoadedAt = Date.now();
                this.presetListMutated = false;
            }
            catch (error) {
                // Keep the last known list for this connection. Command
                // resolution still requires membership in this list; auto-id
                // saving still refreshes before choosing a free slot.
                this.presets = previous;
                this.presetListComplete = false;
                this.rethrowAuthenticationFailure(error);
                this.optionalErrors.push(`presets: ${describeVigiError(error)}`);
            }
        }
        else {
            this.presets = [];
            this.presetsLoadedAt = undefined;
            this.presetListComplete = false;
        }

        if (raw.tours) {
            const previous = this.tours;
            try {
                this.tours = parseTours(await this.api.getTours());
                this.toursLoadedAt = Date.now();
            }
            catch (error) {
                this.tours = previous;
                this.rethrowAuthenticationFailure(error);
                this.optionalErrors.push(`tours: ${describeVigiError(error)}`);
            }
        }
        else {
            this.tours = [];
            this.toursLoadedAt = undefined;
        }

        if (raw.park) {
            let rawPark = config.park_config;
            if (rawPark === undefined || rawPark === null) {
                // A firmware that rejects the combined `name` list still
                // advertises park support. Read park_config separately so the
                // Save Park action can be enabled only after a real value is
                // known instead of writing plugin defaults.
                try {
                    rawPark = await this.api.getParkConfig();
                }
                catch (error) {
                    this.rethrowAuthenticationFailure(error);
                    this.optionalErrors.push(`park: ${describeVigiError(error)}`);
                }
            }
            if (rawPark !== undefined && rawPark !== null) {
                try {
                    const parsed = parseParkConfig(rawPark);
                    if (parsed) {
                        this.parkConfig = parsed;
                        this.parkConfigLoaded = true;
                    }
                    else {
                        this.optionalErrors.push('park: the camera returned an empty park configuration.');
                    }
                }
                catch (error) {
                    this.rethrowAuthenticationFailure(error);
                    this.optionalErrors.push(`park: ${describeVigiError(error)}`);
                }
            }
        }
        else {
            this.parkConfig = undefined;
            this.parkConfigLoaded = false;
        }

        try {
            this.status = parsePtzStatus(await this.api.getPtzStatus());
        }
        catch (error) {
            this.rethrowAuthenticationFailure(error);
            this.optionalErrors.push(`status: ${describeVigiError(error)}`);
        }

        this.detectionState = 'ready';
        this.lastDetectionAt = Date.now();
        this.lastError = undefined;
        this.lastErrorKind = undefined;

        return {
            state: 'ready',
            capability: this.effectiveCapability,
            presets: this.presets,
            tours: this.tours,
            parkConfig: this.parkConfig,
            deviceInfo: this.deviceInfo,
            status: this.status,
        };
    }

    private async ensureReady(): Promise<void> {
        if (this.disposed)
            throw new VigiError('The PTZ controller has been disposed.', 'config');

        if (this.detectionState === 'ready') {
            if (!this.effectiveCapability.pan
                && !this.effectiveCapability.tilt
                && !this.effectiveCapability.zoom)
                throw new VigiError('PTZ is disabled by the selected feature set.', 'config');
            return;
        }

        if (this.detectionState === 'unsupported')
            throw new VigiError(this.lastError || 'The camera reports no PTZ support.', 'unsupported');
        if (this.profile === 'disabled')
            throw new VigiError('PTZ is disabled by the selected feature set.', 'config');

        if (this.detectionState === 'error' && this.lastDetectionAt && Date.now() - this.lastDetectionAt < 5_000)
            throw new VigiError(this.lastError || 'PTZ detection failed.', 'transport');

        await this.detect();

        const state = this.detectionState as PtzDetectionState;
        if (state !== 'ready')
            throw new VigiError(this.lastError || 'PTZ detection failed.', state === 'unsupported' ? 'unsupported' : 'transport');
        if (!this.effectiveCapability.pan
            && !this.effectiveCapability.tilt
            && !this.effectiveCapability.zoom)
            throw new VigiError('PTZ is disabled by the selected feature set.', 'config');
    }

    private enqueue<T>(action: () => Promise<T>): Promise<T> {
        const next = this.commandQueue.then(action);
        this.commandQueue = next.then(() => undefined, () => undefined);
        return next;
    }

    private assertNotDisposed(): void {
        if (this.disposed)
            throw new VigiError('The PTZ controller has been disposed.', 'config');
    }

    private rethrowAuthenticationFailure(error: unknown): void {
        if (error instanceof VigiError && error.authLike)
            throw error;
    }

    private requestOptions(guard?: () => void): VigiRequestOptions {
        return {
            guard: () => {
                this.assertNotDisposed();
                guard?.();
            },
        };
    }

    private enqueueMovement<T>(action: (guard: () => void) => Promise<T>, guard?: () => void): Promise<T> {
        const pendingGeneration = this.pendingMovementGeneration;
        return this.enqueue(async () => {
            const policyGeneration = this.policyGeneration;
            const check = () => {
                guard?.();
                this.assertNotDisposed();
                if (pendingGeneration !== this.pendingMovementGeneration || policyGeneration !== this.policyGeneration)
                    throw new VigiActionCancelledError();
            };
            check();
            // Stops bypass the queue, but a subsequently submitted movement
            // must not overtake an in-flight stop on another HTTP socket.
            while (this.safetyStops.size)
                await Promise.all([...this.safetyStops].map(stop => stop.catch(() => {})));
            check();
            return action(check);
        });
    }

    async command(command: PtzCommand, guard?: () => void): Promise<void> {
        // Releases are safety actions, even after a mode/profile is disabled.
        // They cannot wait behind a stalled movement or configuration write.
        if (isPtzStopCommand(command)) {
            guard?.();
            return this.forceStop();
        }
        return this.enqueueMovement(check => this.commandInternal(command, check), guard);
    }

    private async commandInternal(command: PtzCommand, guard: () => void): Promise<void> {
        await this.ensureReady();
        guard();

        // Local validation must not disturb the current watchdog.
        // performMovement() supersedes it at dispatch and restores it if the
        // replacement request fails.

        for (const [name, value] of [
            ['pan', command.pan],
            ['tilt', command.tilt],
            ['zoom', command.zoom],
            ['speed.pan', command.speed?.pan],
            ['speed.tilt', command.speed?.tilt],
            ['speed.zoom', command.speed?.zoom],
            ['timeout', command.timeout],
        ] as const) {
            if (value !== undefined && !Number.isFinite(value))
                throw new VigiError(`${name} must be a finite number.`, 'config');
        }

        const capability = this.effectiveCapability;
        const movement = (command.movement || 'Relative') as PtzMovement;
        if (!['Absolute', 'Relative', 'Continuous', 'Preset', 'Home'].includes(movement))
            throw new VigiError(`Unknown PTZ movement "${String(command.movement)}".`, 'config');

        if (movement === 'Preset') {
            if (!capability.presets)
                throw new VigiError('Presets are disabled for this camera profile.', 'config');
            this.assertFeatureMovement('preset');
            const preset = await this.resolvePreset(command.preset);
            guard();
            await this.performMovement(options => this.api.gotoPreset(preset, options), guard);
            return;
        }

        if (movement === 'Home') {
            if (capability.home) {
                this.assertFeatureMovement('home');
                await this.performMovement(options => this.api.gotoHome({
                    speedPan: this.homeSpeed('pan'),
                    speedTilt: this.homeSpeed('tilt'),
                    speedZoom: this.homeSpeed('zoom'),
                }, options), guard);
                return;
            }
            if (this.homePreset && capability.presets) {
                this.assertFeatureMovement('preset');
                const home = this.presets.find(preset => preset.id === this.homePreset);
                if (!home)
                    throw new VigiError('The configured home preset no longer exists. Select another Home Preset or retry detection.', 'config');
                await this.performMovement(options => this.api.gotoPreset(home.id, options), guard);
                return;
            }
            // No movement is possible. Leave any existing watchdog in place so
            // a continuous move is still stopped locally.
            this.console?.warn('TP-Link PTZ: this camera has no home position and no home preset is configured.');
            return;
        }

        if (movement === 'Continuous') {
            if (!capability.continuous)
                throw new VigiError('Continuous movement is disabled for this camera profile.', 'config');
            this.assertAxisEnabled('pan', command.pan);
            this.assertAxisEnabled('tilt', command.tilt);
            this.assertAxisEnabled('zoom', command.zoom);
            const pan = capability.pan ? this.velocity('pan', command.pan ?? 0, command.speed?.pan) : 0;
            const tilt = capability.tilt ? this.velocity('tilt', command.tilt ?? 0, command.speed?.tilt) : 0;
            const zoom = capability.zoom ? this.zoomVelocity(command.zoom, command.speed?.zoom) : 0;
            if (pan === 0 && tilt === 0 && zoom === 0) {
                await this.stopInternal();
                return;
            }
            const requestedTimeout = command.timeout && command.timeout > 0 ? command.timeout : this.continuousTimeoutMs;
            // 180000 is the camera's advertised `timeout_default`. Do not
            // truncate a normal Scrypted command timeout below it; the local
            // watchdog and the camera-side timeout both remain in place.
            const timeout = clamp(Math.round(requestedTimeout), 100, 180_000);
            await this.performMovement(options => this.api.continuousMove({ pan, tilt, zoom, timeout }, options), guard, timeout);
            return;
        }

        if (movement === 'Absolute') {
            if (!capability.absolute)
                throw new VigiError('Absolute movement is disabled for this camera profile.', 'config');
            this.assertAxisEnabled('pan', command.pan);
            this.assertAxisEnabled('tilt', command.tilt);
            this.assertAxisEnabled('zoom', command.zoom);

            const raw = this.rawCapability;
            if (!raw)
                throw new VigiError('PTZ capability has not been detected.', 'config');

            // An axis the camera does not have is sent as 0. An axis the
            // camera has but the profile disabled (or the command omitted)
            // must hold its current position; sending 0 would recenter pan or
            // zoom the camera out.
            const needsPanStatus = raw.pan && (!capability.pan || command.pan === undefined);
            const needsTiltStatus = raw.tilt && (!capability.tilt || command.tilt === undefined);
            const needsZoomStatus = raw.zoom && (!capability.zoom || command.zoom === undefined);
            let status: ReturnType<typeof parsePtzStatus> | undefined;
            if (needsPanStatus || needsTiltStatus || needsZoomStatus) {
                try {
                    status = parsePtzStatus(await this.api.getPtzStatus());
                }
                catch (error) {
                    guard();
                    throw new VigiError(
                        'The current PTZ position is unavailable. Include pan/tilt/zoom in the absolute command or retry status.',
                        'transport',
                    );
                }
            }
            // The status read can outlive a reset, stop or policy change.
            guard();

            const pan = !raw.pan
                ? 0
                : capability.pan && command.pan !== undefined
                    ? this.position('pan', command.pan)
                    : this.currentAxis('pan', status);
            const tilt = !raw.tilt
                ? 0
                : capability.tilt && command.tilt !== undefined
                    ? this.position('tilt', command.tilt)
                    : this.currentAxis('tilt', status);
            const zoom = !raw.zoom
                ? 0
                : capability.zoom && command.zoom !== undefined
                    ? this.zoomPosition(command.zoom)
                    : this.currentZoom(status);

            await this.performMovement(options => this.api.absoluteMove({
                pan,
                tilt,
                zoom,
                speedPan: this.movementSpeed('pan', command.speed?.pan),
                speedTilt: this.movementSpeed('tilt', command.speed?.tilt),
                speedZoom: this.movementSpeed('zoom', command.speed?.zoom),
            }, options), guard);
            return;
        }

        // Relative movement is Scrypted's default when movement is omitted.
        if (!capability.relative)
            throw new VigiError('Relative movement is disabled for this camera profile.', 'config');
        this.assertAxisEnabled('pan', command.pan);
        this.assertAxisEnabled('tilt', command.tilt);
        this.assertAxisEnabled('zoom', command.zoom);
        const pan = capability.pan ? this.translation('pan', command.pan ?? 0) : 0;
        const tilt = capability.tilt ? this.translation('tilt', command.tilt ?? 0) : 0;
        const zoom = capability.zoom ? this.zoomTranslation(command.zoom) : 0;
        if (pan === 0 && tilt === 0 && zoom === 0) {
            await this.stopInternal();
            return;
        }
        await this.performMovement(options => this.api.relativeMove({
            pan,
            tilt,
            zoom,
            speedPan: this.movementSpeed('pan', command.speed?.pan),
            speedTilt: this.movementSpeed('tilt', command.speed?.tilt),
            speedZoom: this.movementSpeed('zoom', command.speed?.zoom),
        }, options), guard);
    }

    private async performMovement(action: (options: VigiRequestOptions) => Promise<void>, guard?: () => void, timeout?: number): Promise<void> {
        guard?.();
        const oldDeadline = this.stopWatchdogDeadline;
        // Supersede before sending: a slow acknowledgement must not let an
        // older watchdog interrupt the movement now being accepted.
        this.acceptNewMovement();
        const generation = this.movementGeneration;
        const options = this.requestOptions(() => {
            guard?.();
            // Explicit stops and watchdog stops must fence HTTP retries too,
            // not merely reject the original action's eventual result.
            if (generation !== this.movementGeneration)
                throw new VigiActionCancelledError();
        });
        // The acknowledgement can be arbitrarily late. Start the safety net at
        // dispatch and never extend/rearm it when that acknowledgement arrives.
        if (timeout !== undefined)
            this.scheduleStopWatchdog(timeout + this.stopGraceMs);
        try {
            await action(options);
            guard?.();
        }
        catch (error) {
            // A camera rejection must not silently remove the previous move's
            // safety net. Never restore it over a newer explicit stop/movement.
            if (!this.disposed && generation === this.movementGeneration && oldDeadline !== undefined) {
                const deadline = Math.min(oldDeadline, this.stopWatchdogDeadline ?? oldDeadline);
                this.scheduleStopWatchdog(deadline - Date.now());
            }
            throw error;
        }
    }

    private acceptNewMovement(): void {
        // Supersede the previous continuous move. Incrementing the generation
        // also suppresses an old watchdog stop that may already be queued.
        this.movementGeneration++;
        this.clearStopWatchdog();
    }

    /**
     * Preset, native Home, tour, park and calibration move or arm a pan/tilt
     * movement. Reject them when any camera-supported movement axis is
     * disabled by the selected profile. This closes the gap where a custom
     * profile could still send a preset that moved a disabled axis.
     */
    private assertFeatureMovement(feature: 'preset' | 'home' | 'tour' | 'park' | 'calibration'): void {
        const raw = this.rawCapability;
        if (!raw)
            throw new VigiError('PTZ capability has not been detected.', 'config');
        const disabled: string[] = [];
        if (raw.pan && !this.effectiveCapability.pan)
            disabled.push('pan');
        if (raw.tilt && !this.effectiveCapability.tilt)
            disabled.push('tilt');
        if (raw.zoom && !this.effectiveCapability.zoom)
            disabled.push('zoom');
        if (disabled.length)
            throw new VigiError(`${feature} requires all camera movement axes, but ${disabled.join(' and ')} ${disabled.length === 1 ? 'is' : 'are'} disabled by the selected feature set.`, 'config');
    }

    private assertAxisEnabled(axis: 'pan' | 'tilt' | 'zoom', value: number | undefined): void {
        if (value !== undefined && value !== 0 && !this.effectiveCapability[axis])
            throw new VigiError(`${axis} is disabled by the selected feature set.`, 'config');
    }

    private currentAxis(axis: 'pan' | 'tilt', status: VigiPtzStatus | undefined): number {
        const raw = axis === 'pan' ? status?.positionPan : status?.positionTilt;
        const value = raw === undefined ? NaN : Number(raw);
        if (!Number.isFinite(value))
            throw new VigiError(`The current ${axis} position is unavailable; include ${axis} in the absolute command.`, 'config');
        const range = axis === 'pan' ? this.effectiveCapability.panRange : this.effectiveCapability.tiltRange;
        return clamp(value, range[0], range[1]);
    }

    private currentZoom(status: VigiPtzStatus | undefined): number {
        const value = status?.positionZoom === undefined ? NaN : Number(status.positionZoom);
        if (!Number.isFinite(value))
            throw new VigiError('The current zoom position is unavailable; include zoom in the absolute command.', 'config');
        const range = this.effectiveCapability.zoomRange || [0, 1];
        return clamp(value, range[0], range[1]);
    }

    private movementSpeed(axis: 'pan' | 'tilt' | 'zoom', value: number | undefined): number {
        const capability = this.effectiveCapability;
        // A speed for an axis the camera does not physically have is not the
        // configured default: send 0 (C540 absolute/relative `speed_zoom`
        // must be `"0.000000"`).
        if (!this.rawCapability?.[axis])
            return 0;
        const maximum = axis === 'pan'
            ? capability.speedPanMax
            : axis === 'tilt' ? capability.speedTiltMax : capability.speedZoomMax;
        return clamp(value ?? this.defaultSpeed, 0, 1) * (maximum || 1);
    }

    /**
     * `goto_home_position.speed_*` is an integer 1…64, not the normalized
     * Scrypted 0…1 speed. Map the configured default and omit axes the camera
     * does not have (the schema marks the fields optional).
     */
    private homeSpeed(axis: 'pan' | 'tilt' | 'zoom'): number | undefined {
        if (!this.rawCapability?.[axis])
            return undefined;
        const normalized = clamp(this.defaultSpeed, 0, 1);
        return Math.max(1, Math.min(64, Math.round(1 + normalized * 63)));
    }

    private position(axis: 'pan' | 'tilt', value: number): number {
        const capability = this.effectiveCapability;
        const range = axis === 'pan' ? capability.panRange : capability.tiltRange;
        let normalized = clamp(value, -1, 1);
        if (axis === 'pan' && this.invertPan)
            normalized = -normalized;
        if (axis === 'tilt' && this.invertTilt)
            normalized = -normalized;
        if (range[1] <= range[0])
            return range[0];
        // Preserve exact normalized values for the verified [-1, 1] range.
        if (range[0] === -1 && range[1] === 1)
            return normalized;
        // Scrypted absolute pan/tilt positions are normalized -1…1. The
        // camera may report a different absolute range (for example degrees),
        // so interpolate instead of clamping the normalized value directly.
        const mapped = range[0] + ((normalized + 1) / 2) * (range[1] - range[0]);
        return clamp(mapped, range[0], range[1]);
    }

    private translation(axis: 'pan' | 'tilt', value: number): number {
        // Unverified on cameras with non-[-1, 1] absolute ranges: the verified
        // C540-W uses [-1, 1] for absolute positions, and the relative schema
        // is documented as a normalized translation. Keep relative steps
        // normalized until a hardware capture establishes that they share the
        // absolute coordinate space.
        let normalized = clamp(value, -1, 1);
        if (axis === 'pan' && this.invertPan)
            normalized = -normalized;
        if (axis === 'tilt' && this.invertTilt)
            normalized = -normalized;
        return normalized;
    }

    private velocity(axis: 'pan' | 'tilt', value: number, speed: number | undefined): number {
        let velocity = clamp(value, -1, 1) * (speed === undefined ? 1 : clamp(speed, 0, 1));
        if (axis === 'pan' && this.invertPan)
            velocity = -velocity;
        if (axis === 'tilt' && this.invertTilt)
            velocity = -velocity;
        return clamp(velocity, -1, 1);
    }

    private zoomPosition(value: number | undefined): number {
        const range = this.effectiveCapability.zoomRange || [0, 1];
        const normalized = clamp(value ?? 0, 0, 1);
        return clamp(range[0] + normalized * (range[1] - range[0]), range[0], range[1]);
    }

    private zoomTranslation(value: number | undefined): number {
        // Scrypted uses negative relative/continuous zoom for zoom-out.
        // Absolute zoom positions remain 0..1 in zoomPosition().
        return clamp(value ?? 0, -1, 1);
    }

    private zoomVelocity(value: number | undefined, speed: number | undefined): number {
        if (value === undefined || value === 0)
            return 0;
        return clamp(value, -1, 1) * (speed === undefined ? 1 : clamp(speed, 0, 1));
    }

    private scheduleStopWatchdog(milliseconds: number): void {
        this.clearStopWatchdog();
        if (this.disposed)
            return;
        const token = {};
        const generation = this.movementGeneration;
        this.stopWatchdogToken = token;
        this.stopWatchdogDeadline = Date.now() + Math.max(0, milliseconds);
        this.stopTimer = setTimeout(() => {
            this.stopTimer = undefined;
            if (this.disposed || this.stopWatchdogToken !== token)
                return;
            this.stopWatchdogToken = undefined;
            this.stopWatchdogDeadline = undefined;
            if (generation !== this.movementGeneration)
                return;
            // Safety stops must not wait behind camera configuration writes.
            void this.runSafetyStop(() => this.stopInternal()).catch(() => {
                // The camera timeout is the primary stop mechanism. This local
                // watchdog is only a safety net, so a failure is not actionable.
            });
        }, Math.max(0, milliseconds));
        this.stopTimer.unref?.();
    }

    private clearStopWatchdog(): void {
        if (this.stopTimer)
            clearTimeout(this.stopTimer);
        this.stopTimer = undefined;
        this.stopWatchdogToken = undefined;
        this.stopWatchdogDeadline = undefined;
    }

    private async stopInternal(options?: VigiRequestOptions): Promise<void> {
        this.clearStopWatchdog();
        if (this.disposed)
            return;
        // Use the raw camera capability, not the selected profile. A stop on
        // release must still be sent after the user disables a profile while a
        // continuous move is active.
        const capability = this.rawCapability;
        if (!capability || (!capability.pan && !capability.tilt && !capability.zoom))
            return;
        if (!inferredMovement(capability))
            return;
        // Supersede queued watchdog stops for the movement being stopped.
        this.movementGeneration++;
        await this.api.stop(options);
    }

    stop(): Promise<void> {
        return this.forceStop();
    }

    // Direct best-effort stop for release/settings reset; does not wait for the
    // command queue.
    async forceStop(options?: VigiRequestOptions): Promise<void> {
        this.pendingMovementGeneration++;
        await this.runSafetyStop(() => this.stopInternal(options));
    }

    private runSafetyStop(action: () => Promise<void>): Promise<void> {
        const stop = action();
        const tracked = stop.finally(() => this.safetyStops.delete(tracked));
        this.safetyStops.add(tracked);
        return tracked;
    }

    private clearOptionalErrors(...prefixes: string[]): void {
        this.optionalErrors = this.optionalErrors.filter(entry =>
            !prefixes.some(prefix => entry.startsWith(prefix)));
    }

    async refreshPresets(): Promise<VigiPreset[]> {
        if (!this.rawCapability?.presets && !this.effectiveCapability.presets)
            throw new VigiError('This camera does not support presets.', 'unsupported');
        // A failed refresh cannot leave stale completeness authorizing a save.
        this.presetListComplete = false;
        const presets = await this.api.getPresets(this.rawCapability?.presetMax || 300);
        this.presets = presets;
        this.presetListComplete = presets.complete !== false;
        this.presetsLoadedAt = Date.now();
        this.presetListMutated = false;
        // A successful read makes earlier optional/refresh errors stale.
        this.clearOptionalErrors('presets:', 'preset refresh after');
        return this.presets;
    }

    savePreset(name: string, requestedId?: number, guard?: () => void): Promise<{ id: number; name: string }> {
        return this.enqueue(() => {
            guard?.();
            return this.savePresetInternal(name, requestedId, guard);
        });
    }

    private async savePresetInternal(name: string, requestedId?: number, guard?: () => void): Promise<{ id: number; name: string }> {
        this.assertNotDisposed();
        if (!this.effectiveCapability.presets)
            throw new VigiError('Presets are disabled for this camera profile.', 'config');
        const trimmed = (name || '').trim();
        if (!trimmed)
            throw new VigiError('A preset name is required.', 'config');
        if (trimmed.length > 128)
            throw new VigiError('The preset name is too long (maximum 128 characters).', 'config');

        const maximum = this.rawCapability?.presetMax || 300;
        const explicitId = requestedId !== undefined && requestedId !== null && requestedId !== 0;
        if (!explicitId) {
            // Never guess the next id from an empty/stale list: preset 1 may
            // already exist on the camera and save_ptz would overwrite it.
            if (!this.isPresetListKnown() || !this.presetListComplete || Date.now() - (this.presetsLoadedAt || 0) > 5_000) {
                try {
                    await this.refreshPresets();
                }
                catch (error) {
                    throw new VigiError(
                        'The camera preset list is unavailable. Retry detection, or enter an explicit preset id to avoid overwriting an existing preset.',
                        'config',
                    );
                }
            }
            if (!this.presetListComplete)
                throw new VigiError('The camera preset list is incomplete. Enter an explicit preset id to avoid overwriting an existing preset.', 'config');
        }

        let id: number;
        if (explicitId) {
            id = Math.round(requestedId);
            if (!Number.isFinite(id) || id < 1 || id > maximum)
                throw new VigiError(`Preset id must be between 1 and ${maximum}.`, 'config');
            const existing = this.presets.find(preset => preset.id === String(id));
            if (existing?.readOnly)
                throw new VigiError(`Preset ${id} is read-only on the camera.`, 'config');
        }
        else {
            const used = new Set(this.presets.map(preset => Number(preset.id)).filter(Number.isFinite));
            id = 0;
            for (let candidate = 1; candidate <= maximum; candidate++) {
                if (!used.has(candidate)) {
                    id = candidate;
                    break;
                }
            }
            if (!id)
                throw new VigiError('No free preset slot is available.', 'config');
        }

        // The optional pre-write refresh above can take a camera round trip.
        // Re-check the connection immediately before the mutation.
        guard?.();
        this.assertNotDisposed();
        if (!this.effectiveCapability.presets)
            throw new VigiError('Presets are disabled for this camera profile.', 'config');
        await this.api.setPreset(id, trimmed, true, this.requestOptions(guard));
        this.presetListMutated = true;
        try {
            await this.refreshPresets();
        }
        catch (error) {
            this.optionalErrors.push(`preset refresh after save: ${describeVigiError(error)}`);
        }
        // Merge the saved id even when the refresh succeeded but omitted it
        // (for example a camera that needs a moment before listing the new
        // preset). The local list must keep the user's action visible.
        const existing = this.presets.find(preset => preset.id === String(id));
        if (existing)
            existing.name = trimmed;
        else
            this.presets.push({ id: String(id), name: trimmed, readOnly: false });
        return { id, name: trimmed };
    }

    deletePreset(id: string, guard?: () => void): Promise<VigiPreset> {
        return this.enqueue(() => {
            guard?.();
            return this.deletePresetInternal(id, guard);
        });
    }

    private async deletePresetInternal(id: string, guard?: () => void): Promise<VigiPreset> {
        this.assertNotDisposed();
        if (!this.effectiveCapability.presets)
            throw new VigiError('Presets are disabled for this camera profile.', 'config');
        const preset = this.presets.find(entry => entry.id === String(id));
        if (!preset)
            throw new VigiError(`Preset ${id} was not found.`, 'config');
        if (preset.readOnly)
            throw new VigiError(`Preset ${id} is read-only on the camera.`, 'config');
        await this.api.removePreset(preset.id, this.requestOptions(guard));
        this.presetListMutated = true;
        try {
            await this.refreshPresets();
        }
        catch (error) {
            this.optionalErrors.push(`preset refresh after delete: ${describeVigiError(error)}`);
            this.presets = this.presets.filter(entry => entry.id !== preset.id);
        }
        return preset;
    }

    renamePreset(id: string, name: string, guard?: () => void): Promise<VigiPreset> {
        return this.enqueue(() => {
            guard?.();
            return this.renamePresetInternal(id, name, guard);
        });
    }

    private async renamePresetInternal(id: string, name: string, guard?: () => void): Promise<VigiPreset> {
        this.assertNotDisposed();
        if (!this.effectiveCapability.presets)
            throw new VigiError('Presets are disabled for this camera profile.', 'config');
        const preset = this.presets.find(entry => entry.id === String(id));
        if (!preset)
            throw new VigiError(`Preset ${id} was not found.`, 'config');
        if (preset.readOnly)
            throw new VigiError(`Preset ${id} is read-only on the camera.`, 'config');
        const trimmed = (name || '').trim();
        if (!trimmed)
            throw new VigiError('A preset name is required.', 'config');
        if (trimmed.length > 128)
            throw new VigiError('The preset name is too long (maximum 128 characters).', 'config');
        // set_preset takes an integer id. A non-numeric camera/cache id cannot
        // be renamed safely; reject it rather than sending NaN.
        const numericId = Number(preset.id);
        if (!Number.isInteger(numericId) || numericId < 1)
            throw new VigiError(`Preset ${preset.id} has a non-numeric id and cannot be renamed.`, 'config');
        await this.api.setPreset(numericId, trimmed, false, this.requestOptions(guard));
        this.presetListMutated = true;
        try {
            await this.refreshPresets();
        }
        catch (error) {
            this.optionalErrors.push(`preset refresh after rename: ${describeVigiError(error)}`);
            const existing = this.presets.find(entry => entry.id === preset.id);
            if (existing)
                existing.name = trimmed;
        }
        return { ...preset, name: trimmed };
    }

    async refreshTours(): Promise<VigiTour[]> {
        if (!this.rawCapability?.tours && !this.effectiveCapability.tours)
            throw new VigiError('This camera does not support tours.', 'unsupported');
        this.tours = parseTours(await this.api.getTours());
        this.toursLoadedAt = Date.now();
        this.clearOptionalErrors('tours:', 'tour refresh after');
        return this.tours;
    }

    private requireTour(id: number): VigiTour {
        if (!Number.isInteger(id) || id < 1 || id > (this.rawCapability?.tourMax || 8))
            throw new VigiError('Invalid tour id.', 'config');
        if (this.toursLoadedAt === undefined)
            throw new VigiError('The camera tour list is unavailable. Retry detection before using a tour.', 'config');
        const tour = this.tours.find(entry => entry.id === id);
        if (!tour)
            throw new VigiError(`Tour ${id} is not in the current camera tour list.`, 'config');
        return tour;
    }

    async operateTour(id: number, action: 'start' | 'stop' | 'pause', guard?: () => void): Promise<void> {
        if (action === 'start') {
            const tourGeneration = this.tourStartGenerations.get(id);
            return this.enqueueMovement(async check => {
                await this.operateTourInternal(id, action, check);
                check();
            }, () => {
                guard?.();
                if (tourGeneration !== this.tourStartGenerations.get(id))
                    throw new VigiActionCancelledError('The queued tour start was cancelled by a newer tour stop or pause.');
            });
        }
        // Stop/pause are safety controls and must not wait behind a long
        // movement or configuration write.
        guard?.();
        // Invalid actions must not cancel a legitimate pending tour start.
        if ((action === 'stop' || action === 'pause') && Number.isInteger(id) && id >= 1 && id <= (this.rawCapability?.tourMax || 8))
            this.tourStartGenerations.set(id, (this.tourStartGenerations.get(id) || 0) + 1);
        return this.runSafetyStop(() => this.operateTourInternal(id, action, guard));
    }

    private async operateTourInternal(id: number, action: 'start' | 'stop' | 'pause', guard?: () => void): Promise<void> {
        this.assertNotDisposed();
        if (!['start', 'stop', 'pause'].includes(action))
            throw new VigiError('Invalid tour action.', 'config');

        const raw = this.rawCapability;
        if (!raw?.tours)
            throw new VigiError('This camera does not support tours.', 'unsupported');
        if (!Number.isInteger(id) || id < 1 || id > (raw.tourMax || 8))
            throw new VigiError('Invalid tour id.', 'config');

        if (action === 'start') {
            // Starting a tour creates movement, so it keeps every gate. Stop
            // and pause are safety controls: they must remain available when
            // the profile/toggles disable tours, every axis is disabled, or
            // the tour list could not be read.
            if (!this.effectiveCapability.tours)
                throw new VigiError('Tours are disabled for this camera profile.', 'config');
            this.requireTour(id);
            this.assertFeatureMovement('tour');
            await this.performMovement(options => this.api.operateTour(id, action, options), guard);
        }
        else {
            await this.api.operateTour(id, action, this.requestOptions(guard));
        }
        // Stop/pause deliberately do not call acceptNewMovement(): they must
        // not cancel an unrelated continuous-move watchdog.
        try {
            await this.refreshTours();
        }
        catch (error) {
            this.optionalErrors.push(`tour refresh after action: ${describeVigiError(error)}`);
        }
    }

    modifyTour(id: number, name: string, recurringTimes?: number, recurringDuration?: number, guard?: () => void): Promise<void> {
        return this.enqueue(() => {
            guard?.();
            return this.modifyTourInternal(id, name, recurringTimes, recurringDuration, guard);
        });
    }

    private async modifyTourInternal(id: number, name: string, recurringTimes?: number, recurringDuration?: number, guard?: () => void): Promise<void> {
        this.assertNotDisposed();
        if (!this.effectiveCapability.tours)
            throw new VigiError('Tours are disabled for this camera profile.', 'config');
        this.requireTour(id);
        const trimmed = (name || '').trim();
        if (!trimmed)
            throw new VigiError('A tour name is required.', 'config');
        if (trimmed.length > 256)
            throw new VigiError('The tour name is too long (maximum 256 characters).', 'config');
        if (recurringTimes !== undefined) {
            const range = this.rawCapability?.tourTimesRange || [1, 100];
            if (!Number.isInteger(recurringTimes) || recurringTimes < range[0] || recurringTimes > range[1])
                throw new VigiError(`Tour recurring times must be between ${range[0]} and ${range[1]}.`, 'config');
        }
        if (recurringDuration !== undefined) {
            // The fixture default (36000) and the advertised range
            // (1000…10000) disagree on the unit, so a range check would reject
            // valid values. Validate the parts that are unit-independent:
            // positive, integer and no more than one day in milliseconds.
            const maximumDuration = 24 * 60 * 60 * 1000;
            if (!Number.isInteger(recurringDuration) || recurringDuration <= 0 || recurringDuration > maximumDuration)
                throw new VigiError(`Tour recurring duration must be a positive integer no greater than ${maximumDuration}.`, 'config');
        }
        await this.api.modifyTour(id, trimmed, recurringTimes, recurringDuration, this.requestOptions(guard));
        try {
            await this.refreshTours();
        }
        catch (error) {
            this.optionalErrors.push(`tour refresh after save: ${describeVigiError(error)}`);
            const existing = this.tours.find(tour => tour.id === id);
            if (existing) {
                existing.name = trimmed;
                if (recurringTimes !== undefined)
                    existing.recurringTimes = recurringTimes;
                if (recurringDuration !== undefined)
                    existing.recurringDuration = recurringDuration;
            }
        }
    }

    savePark(config: VigiParkConfig, guard?: () => void): Promise<void> {
        return this.enqueue(() => {
            guard?.();
            return this.saveParkInternal(config, guard);
        });
    }

    private async saveParkInternal(config: VigiParkConfig, guard?: () => void): Promise<void> {
        this.assertNotDisposed();
        if (!this.effectiveCapability.park)
            throw new VigiError('Park is disabled for this camera profile.', 'config');
        const range = this.rawCapability?.parkTimeRange || [5, 720];
        const parkTime = Math.round(config.parkTime);
        if (!Number.isFinite(parkTime) || parkTime < range[0] || parkTime > range[1])
            throw new VigiError(`Park time must be between ${range[0]} and ${range[1]} (camera units).`, 'config');
        const modes = this.rawCapability?.parkModes || [];
        if (modes.length && !modes.includes(config.actionMode))
            throw new VigiError(`Park action mode must be one of: ${modes.join(', ')}.`, 'config');
        if (!Number.isFinite(config.actionId) || config.actionId < 0)
            throw new VigiError('A valid park action id is required.', 'config');
        if (config.enabled) {
            this.assertFeatureMovement('park');
            if (config.actionMode === 'tour') {
                const maximum = this.rawCapability?.tourMax || 8;
                if (config.actionId < 1 || config.actionId > maximum)
                    throw new VigiError(`Park tour id must be between 1 and ${maximum}.`, 'config');
                this.requireTour(config.actionId);
            }
            else if (config.actionMode === 'preset') {
                const maximum = this.rawCapability?.presetMax || 300;
                if (config.actionId < 1 || config.actionId > maximum)
                    throw new VigiError(`Park preset id must be between 1 and ${maximum}.`, 'config');
                this.requirePreset(config.actionId);
            }
        }
        await this.api.setParkConfig({ ...config, parkTime }, this.requestOptions(guard));
        this.parkConfig = { ...config, parkTime };
        this.parkConfigLoaded = true;
    }

    quickPark(guard?: () => void): Promise<void> {
        return this.enqueueMovement(check => this.quickParkInternal(check), guard);
    }

    private async quickParkInternal(guard: () => void): Promise<void> {
        this.assertNotDisposed();
        if (!this.effectiveCapability.park)
            throw new VigiError('Park is disabled for this camera profile.', 'config');
        this.assertFeatureMovement('park');
        // Quick park starts a pan/tilt movement. Supersede the local
        // continuous watchdog after validation and before the camera call.
        await this.performMovement(options => this.api.quickPark(options), guard);
    }

    calibrate(guard?: () => void): Promise<void> {
        return this.enqueueMovement(check => this.calibrateInternal(check), guard);
    }

    private async calibrateInternal(guard: () => void): Promise<void> {
        this.assertNotDisposed();
        if (!this.effectiveCapability.calibrate)
            throw new VigiError('Calibration is disabled for this camera profile.', 'config');
        this.assertFeatureMovement('calibration');
        // Calibration moves through the full range and can take far longer
        // than a continuous move. Supersede the local watchdog before the
        // camera call so an old timeout cannot stop it mid-calibration.
        await this.performMovement(options => this.api.calibrate(options), guard);
    }

    async refreshStatus(): Promise<VigiPtzStatus> {
        const status = parsePtzStatus(await this.api.getPtzStatus());
        this.status = status;
        return status;
    }

    private requirePreset(id: number): VigiPreset {
        if (this.presetsLoadedAt === undefined)
            throw new VigiError('The camera preset list is unavailable. Retry detection before using a preset.', 'config');
        const preset = this.presets.find(entry => entry.id === String(id));
        if (!preset)
            throw new VigiError(`Preset ${id} is not in the current camera preset list.`, 'config');
        return preset;
    }

    private async resolvePreset(value: string | undefined): Promise<string> {
        if (value === undefined || value === null || value === '')
            throw new VigiError('No preset was selected.', 'config');
        if (this.presetsLoadedAt === undefined)
            throw new VigiError('The camera preset list is unavailable. Retry detection before using a preset.', 'config');
        const stringValue = String(value);
        const byId = this.presets.find(preset => preset.id === stringValue);
        if (byId)
            return byId.id;
        const byName = this.presets.find(preset => preset.name.toLowerCase() === stringValue.toLowerCase());
        if (byName)
            return byName.id;
        // Do not fall back to a numeric id that is not in the current list:
        // Scrypted may be showing a stale cached name/id after a reconnect.
        throw new VigiError(`Preset "${stringValue}" is not in the current camera preset list.`, 'config');
    }

    dispose(): void {
        this.disposed = true;
        this.clearStopWatchdog();
    }
}
