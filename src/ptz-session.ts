import { createHash } from 'crypto';
import {
    PtzCommand,
    PtzConsole,
    PtzController,
    PtzFeatureToggles,
    PtzProfile,
    VigiPtzApi,
    applyProfile,
    isPtzStopCommand,
} from './ptz-controller';
import { CachedConnectionIdentity, DetectionCache, detectionCacheVersion, sanitizeDetectionCache } from './ptz-cache';
import { VigiActionCancelledError, VigiError, VigiErrorKind, describeVigiError } from './vigi-error';
import { VigiHttpApi } from './vigi-http-api';
import {
    VigiDeviceInfo,
    VigiParkConfig,
    VigiPreset,
    VigiPtzCapability,
    VigiPtzStatus,
    VigiTour,
    parseCapability,
} from './vigi-types';
import { ResolvedConnection, formatStatus } from './ptz-utils';

export type MixinDetectionState = 'unknown' | 'detecting' | 'ready' | 'unsupported' | 'error' | 'unconfigured';

export const detectionCacheKey = 'detectionCache';
export const homePresetKey = 'homePreset';
export const passwordEpochKey = 'passwordEpoch';
export const parkEnabledKey = 'parkEnabled';
export const parkTimeKey = 'parkTime';
export const parkModeKey = 'parkMode';
export const parkActionIdKey = 'parkActionId';

/**
 * Selections that only make sense for the connection whose preset/tour list
 * produced them. They are cleared whenever the connection scope is
 * invalidated so a stale numeric id cannot be replayed against a new camera.
 */
export const connectionScopedSettingKeys = [
    'deletePreset',
    'renamePreset',
    'presetId',
    'tourSelection',
    'tourId',
] as const;

export type ParkField = 'enabled' | 'parkTime' | 'actionMode' | 'actionId';

export const parkSaveFields: readonly ParkField[] = ['enabled', 'parkTime', 'actionMode', 'actionId'];

export interface ParkSaveEdits {
    enabled?: boolean;
    parkTime?: number;
    actionMode?: string;
    actionId?: number;
}

export interface PtzSessionStorage {
    getItem(key: string): string | null | undefined;
    setItem(key: string, value: string): void;
    removeItem(key: string): void;
}

export type SessionConnection = ResolvedConnection;

export interface PtzSessionControllerOptions {
    profile: PtzProfile;
    toggles: PtzFeatureToggles;
    defaultSpeed: number;
    continuousTimeoutMs: number;
    stopGraceMs: number;
    invertPan: boolean;
    invertTilt: boolean;
    homePreset?: string;
}

export interface PtzSessionClient extends VigiPtzApi {
    close(): void;
}

export interface PtzSessionOptions {
    storage: PtzSessionStorage;
    getConnection(): Promise<SessionConnection>;
    getControllerOptions(): PtzSessionControllerOptions;
    createClient?(connection: SessionConnection): PtzSessionClient;
    console: PtzConsole;
    log?(level: 'log' | 'warn' | 'error', message: string, error?: unknown): void;
    onStateChanged?(): void;
    getConnectionHint?(): { host?: string; username?: string };
    shouldRedetect?(): boolean;
    getRedetectDelayMs?(): number;
    logOptionalReadFailures?(): boolean;
    getCapabilitySummary?(): string;
}

/**
 * A connection fingerprint. The password is included as a hash only; the
 * stored cache never contains the password. The epoch also invalidates the
 * cache when a password is changed and later changed back (A → B → A).
 */
export function connectionFingerprint(connection: SessionConnection, passwordEpoch: number): string {
    const passwordHash = createHash('sha256').update(connection.password).digest('hex');
    return createHash('sha256')
        .update([
            'vigi-ptz-v1',
            connection.host,
            String(connection.port),
            connection.username,
            String(connection.channel),
            String(passwordEpoch),
            passwordHash,
        ].join('\0'))
        .digest('hex');
}

function connectionIdentity(connection: SessionConnection): CachedConnectionIdentity {
    return {
        host: connection.host,
        port: connection.port,
        username: connection.username,
    };
}

export class PtzSession {
    private readonly storage: PtzSessionStorage;
    private readonly options: PtzSessionOptions;
    private readonly onStateChanged?: () => void;

    private client?: PtzSessionClient;
    private controller?: PtzController;
    private detectionPromise?: Promise<void>;
    private redetectTimer?: ReturnType<typeof setTimeout>;
    private clientResetTimer?: ReturnType<typeof setTimeout>;
    private clientResetToken = 0;
    private destroyed = false;
    private connectionGeneration = 0;
    /** The connection generation that installed the current controller. */
    private controllerGeneration = 0;
    /** True while a manual retry/re-verification is in flight. */
    private retryInProgress = false;
    /** A retry must not let an older in-flight detection restore trust. */
    private trustSuspended = false;
    private detectionToken = 0;
    private closePromise?: Promise<void>;

    private detectionState: MixinDetectionState = 'unknown';
    private lastDetectionFailureKind?: VigiErrorKind;
    private lastErrorText?: string;
    private lastDetectionAt?: number;
    private lastStatusText?: string;
    private lastLogKey?: string;
    private lastCommandErrorKey?: string;
    private lastActionFailure?: {
        error: unknown;
        generation: number;
        controller?: PtzController;
        state: MixinDetectionState;
    };

    private parkDirty = false;
    private parkDirtyFields = new Set<ParkField>();
    private parkConfigLoaded = false;
    private cachedRawCapability?: VigiPtzCapability;
    private cachedUnsupported = false;
    private cachedPresets: VigiPreset[] = [];
    private cachedTours: VigiTour[] = [];
    private cachedParkConfig?: VigiParkConfig;
    private cachedDeviceInfo?: VigiDeviceInfo;
    private cachedFingerprint?: string;
    private cachedConnection?: CachedConnectionIdentity;
    private connectionScopeInvalidated = false;
    /** An intentional reset is closing/replacing the current connection. */
    private resettingConnection = false;
    /**
     * True only after ensureClient() has resolved the current connection and
     * verified its fingerprint. Cached preset/tour/park values are never shown
     * or used for writes before that, because they may belong to a previous
     * camera (for example when the parent camera changed with auto-detect off).
     */
    private cacheTrusted = false;

    constructor(options: PtzSessionOptions) {
        this.options = options;
        this.storage = options.storage;
        this.onStateChanged = options.onStateChanged;
        this.loadDetectionCache();
        this.clearCacheForChangedHint();
    }

    getState(): MixinDetectionState {
        return this.detectionState;
    }

    isCachedUnsupported(): boolean {
        return this.cachedUnsupported;
    }

    getLastErrorText(): string | undefined {
        return this.lastErrorText;
    }

    setLastErrorText(message: string | undefined): void {
        this.lastErrorText = message;
    }

    getLastDetectionAt(): number | undefined {
        return this.lastDetectionAt;
    }

    getLastStatusText(): string | undefined {
        return this.lastStatusText;
    }

    setLastStatusText(text: string | undefined): void {
        this.lastStatusText = text;
    }

    getController(): PtzController | undefined {
        return this.connectionScopeInvalidated ? undefined : this.controller;
    }

    getControllerCapability(): VigiPtzCapability | undefined {
        return this.connectionScopeInvalidated ? undefined : this.controller?.getCapability();
    }

    isConnectionTrusted(): boolean {
        return this.cacheTrusted;
    }

    /** Fence UI continuations as well as queued controller operations. */
    captureConnectionScope(): () => boolean {
        const generation = this.connectionGeneration;
        return () => !this.destroyed && !this.connectionScopeInvalidated
            && !this.retryInProgress && generation === this.connectionGeneration;
    }

    /** A genuine current-action failure may itself have closed the client. */
    isCurrentActionFailure(error: unknown): boolean {
        const failure = this.lastActionFailure;
        return !!failure && !this.destroyed && !this.connectionScopeInvalidated && !this.retryInProgress
            && failure.error === error && failure.generation === this.connectionGeneration
            && failure.controller === this.controller && failure.state === this.detectionState;
    }

    getRawCapability(): VigiPtzCapability | undefined {
        if (this.detectionState === 'unconfigured')
            return undefined;
        return (this.connectionScopeInvalidated ? undefined : this.controller?.getRawCapability())
            || this.cachedRawCapability;
    }

    getCachedRawCapability(): VigiPtzCapability | undefined {
        return this.cachedRawCapability;
    }

    /**
     * The raw capability from the last successful detection, with the current
     * profile/toggles applied. Cached booleans may stay visible while a
     * same-camera connection is offline, but they must obey the selected
     * feature set (for example Pan/Tilt only disables presets/tours).
     */
    private cachedEffectiveCapability(): VigiPtzCapability | undefined {
        if (!this.cacheTrusted || !this.cachedRawCapability)
            return undefined;
        try {
            const options = this.options.getControllerOptions();
            return applyProfile(this.cachedRawCapability, options.profile, options.toggles);
        }
        catch {
            return undefined;
        }
    }

    private effectivePresetCapability(): boolean {
        const controller = this.connectionScopeInvalidated ? undefined : this.controller;
        if (controller?.getState() === 'ready')
            return controller.getCapability().presets;
        // The controller failed detection for this still-matching connection;
        // the trusted last-known raw capability is the best available answer,
        // but it must still honour the current profile/toggles.
        return this.cachedEffectiveCapability()?.presets === true;
    }

    private effectiveTourCapability(): boolean {
        const controller = this.connectionScopeInvalidated ? undefined : this.controller;
        if (controller?.getState() === 'ready')
            return controller.getCapability().tours;
        return this.cachedEffectiveCapability()?.tours === true;
    }

    getPresetSource(): VigiPreset[] {
        // Until the connection is verified, cached preset names/ids may belong
        // to a different camera. Nothing is actionable or safe to display.
        if (!this.cacheTrusted)
            return [];
        const controller = this.connectionScopeInvalidated ? undefined : this.controller;
        const controllerPresets = controller?.getPresets() || [];
        // A profile that disables presets must not expose stale cached names.
        if (!this.effectivePresetCapability())
            return [];
        const failed = controller?.getOptionalErrors().some(entry => entry.startsWith('presets:')) || false;
        if (controller?.getState() === 'ready' && !failed)
            return controllerPresets;
        if (this.cachedPresets.length)
            return this.cachedPresets;
        return controllerPresets;
    }

    getTourSource(): VigiTour[] {
        if (!this.cacheTrusted)
            return [];
        const controller = this.connectionScopeInvalidated ? undefined : this.controller;
        const controllerTours = controller?.getTours() || [];
        if (!this.effectiveTourCapability())
            return [];
        const failed = controller?.getOptionalErrors().some(entry => entry.startsWith('tours:')) || false;
        if (controller?.getState() === 'ready' && !failed)
            return controllerTours;
        if (this.cachedTours.length)
            return this.cachedTours;
        return controllerTours;
    }

    getParkConfig(): VigiParkConfig | undefined {
        const controller = this.connectionScopeInvalidated ? undefined : this.controller;
        const current = controller?.getParkConfig();
        if (current)
            return current;
        return this.cacheTrusted ? this.cachedParkConfig : undefined;
    }

    isParkConfigLoaded(): boolean {
        return this.cacheTrusted && this.parkConfigLoaded;
    }

    isParkDirty(): boolean {
        return this.parkDirty;
    }

    isParkFieldDirty(field: ParkField): boolean {
        return this.parkDirtyFields.has(field);
    }

    markParkDirty(field?: ParkField | readonly ParkField[]): void {
        if (field === undefined) {
            for (const entry of parkSaveFields)
                this.parkDirtyFields.add(entry);
        }
        else if (typeof field === 'string') {
            this.parkDirtyFields.add(field);
        }
        else {
            for (const entry of field)
                this.parkDirtyFields.add(entry);
        }
        this.parkDirty = this.parkDirtyFields.size > 0;
    }

    private allParkFieldsDirty(): boolean {
        return parkSaveFields.every(field => this.parkDirtyFields.has(field));
    }

    clearParkDirty(): void {
        this.parkDirty = false;
        this.parkDirtyFields.clear();
    }

    canSavePark(): boolean {
        // Never let Save Park write plugin defaults or a previous camera's
        // park config. It is available only after the connection fingerprint
        // was verified and either the current controller has a loaded park
        // config or the user explicitly edited every park field. A cached park
        // config with no current controller is not enough.
        if (!this.cacheTrusted)
            return false;
        if (this.allParkFieldsDirty())
            return true;
        const controller = this.connectionScopeInvalidated ? undefined : this.controller;
        return !!controller && controller.isParkConfigLoaded() && !!controller.getParkConfig();
    }

    /**
     * Entry guard for every camera-write setting. The connection must be
     * verified (cache trust) and the current controller must be ready; a
     * write must never run while detection is pending, failed or retrying.
     */
    assertCameraWriteReady(): void {
        if (!this.cacheTrusted) {
            throw new VigiError(
                'The camera connection is not verified yet. Wait for detection or press Retry Detection before using camera write actions.',
                'config',
            );
        }
        const controller = this.connectionScopeInvalidated ? undefined : this.controller;
        if (this.detectionState !== 'ready' || !controller || controller.getState() !== 'ready') {
            throw new VigiError(
                'The camera is not ready for camera write actions. Wait for detection or press Retry Detection and try again.',
                'config',
            );
        }
    }

    assertParkReadyForSave(controller?: PtzController): void {
        const ready = controller
            ? (controller.isParkConfigLoaded() && !!controller.getParkConfig() || this.allParkFieldsDirty())
            : this.canSavePark();
        if (!ready)
            throw new VigiError(
                'The camera park configuration has not been read for the current connection. Retry detection, or edit every park field explicitly before saving.',
                'config',
            );
    }

    /**
     * Build the park payload from the *current* controller after the connection
     * was ensured and detected. Unedited fields come from the camera's own park
     * config, never from cached settings or plugin defaults. Detected action
     * mode and type are preserved (an unsupported mode is not silently coerced
     * to `preset`); the controller's save validation then decides whether the
     * camera advertises that mode.
     */
    parkConfigForSave(controller: PtzController, edits: ParkSaveEdits): VigiParkConfig {
        this.assertParkReadyForSave(controller);
        const current = controller.getParkConfig();
        const loaded = controller.isParkConfigLoaded() && !!current;
        const dirty = (field: ParkField) => this.isParkFieldDirty(field);

        const editMode = edits.actionMode === undefined ? undefined : String(edits.actionMode).trim();
        const enabled = loaded && !dirty('enabled') ? current!.enabled : edits.enabled === true;
        const parkTime = loaded && !dirty('parkTime') ? current!.parkTime : Number(edits.parkTime);
        const actionMode = loaded && !dirty('actionMode') ? current!.actionMode : editMode;
        const actionId = loaded && !dirty('actionId') ? current!.actionId : Number(edits.actionId);

        if (!actionMode)
            throw new VigiError('A park action mode is required.', 'config');

        return {
            enabled,
            parkTime,
            actionMode,
            actionId,
            // Preserve the camera's `id`/`index` selector when it was read.
            type: loaded ? (current!.type || 'id') : 'id',
        };
    }

    getDeviceInfo(): VigiDeviceInfo | undefined {
        return (this.connectionScopeInvalidated ? undefined : this.controller?.getDeviceInfo())
            || this.cachedDeviceInfo;
    }

    getOptionalErrors(): string[] {
        return this.connectionScopeInvalidated ? [] : this.controller?.getOptionalErrors() || [];
    }

    getScryptedCapabilities() {
        const controller = this.connectionScopeInvalidated ? undefined : this.controller;
        if (!controller)
            return { pan: false, tilt: false, zoom: false, presets: {} as Record<string, string> };
        const capabilities = controller.getScryptedCapabilities();
        // Preset ids are actionable. Publish them only for a verified, ready
        // controller; cached or failed-connection ids must not appear.
        if (!this.cacheTrusted
            || this.detectionState !== 'ready'
            || controller.getState() !== 'ready') {
            capabilities.presets = {};
            return capabilities;
        }
        if (!controller.getCapability().presets) {
            capabilities.presets = {};
        }
        else if (this.cachedPresets.length
            && controller.getOptionalErrors().some(entry => entry.startsWith('presets:'))) {
            capabilities.presets = {};
            for (const preset of this.cachedPresets) {
                if (preset && typeof preset.id === 'string' && typeof preset.name === 'string')
                    capabilities.presets[preset.id] = preset.name;
            }
        }
        return capabilities;
    }

    setControllerOptions(options: Partial<PtzSessionControllerOptions>): void {
        this.controller?.setOptions(options);
    }

    clearHomePreset(): void {
        this.removeStorageItem(homePresetKey);
        this.controller?.setOptions({ homePreset: '' });
    }

    bumpPasswordEpoch(): void {
        const epoch = this.readPasswordEpoch();
        try {
            this.storage.setItem(passwordEpochKey, String(epoch + 1));
        }
        catch {
            // A storage failure must not block re-detection; the password
            // hash in the fingerprint still changes the connection identity.
        }
        // Clear immediately so the UI (and any command waiting on detection)
        // cannot use preset/tour names from the previous password/camera.
        this.invalidateConnectionScopedState();
    }

    private removeStorageItem(key: string): void {
        try {
            this.storage.removeItem(key);
        }
        catch {
            // Cache cleanup is best-effort.
        }
    }

    invalidateConnectionScope(): void {
        this.invalidateConnectionScopedState();
    }

    /**
     * Clear every connection-scoped cache value. A state that belongs to the
     * old camera must never be shown or sent to a new one.
     */
    private invalidateConnectionScopedState(
        fingerprint?: string,
        identity?: CachedConnectionIdentity,
    ): void {
        this.resettingConnection = true;
        // The current controller still holds the old camera's presets/tours.
        // Ignore it for display and commands until a new client is installed.
        this.connectionScopeInvalidated = !!(this.controller || this.client);
        this.cacheTrusted = false;
        this.cachedRawCapability = undefined;
        this.cachedUnsupported = false;
        this.cachedPresets = [];
        this.cachedTours = [];
        this.cachedParkConfig = undefined;
        this.cachedDeviceInfo = undefined;
        this.cachedFingerprint = fingerprint;
        this.cachedConnection = identity;
        this.parkDirty = false;
        this.parkDirtyFields.clear();
        this.parkConfigLoaded = false;
        this.lastStatusText = undefined;
        this.lastDetectionAt = undefined;
        this.lastDetectionFailureKind = undefined;
        this.lastErrorText = undefined;
        // A new camera's identical error must be logged, not suppressed by the
        // previous connection's dedup key.
        this.lastLogKey = undefined;
        this.lastCommandErrorKey = undefined;
        this.lastActionFailure = undefined;
        this.removeStorageItem(detectionCacheKey);
        this.removeStorageItem(homePresetKey);
        // Preset/tour selections are ids from the old camera's lists. Clear
        // them so the UI cannot resubmit an id that happens to exist on the
        // new camera.
        for (const key of connectionScopedSettingKeys)
            this.removeStorageItem(key);
        this.controller?.setOptions({ homePreset: '' });
        if (this.detectionState !== 'detecting')
            this.detectionState = 'unknown';
        this.notify();
    }

    private clearCacheForChangedHint(): void {
        let hint: { host?: string; username?: string } | undefined;
        try {
            hint = this.options.getConnectionHint?.();
        }
        catch {
            hint = undefined;
        }
        if (!hint || !this.cachedConnection)
            return;
        if (hint.host && hint.host !== this.cachedConnection.host
            || hint.username && hint.username !== this.cachedConnection.username)
            this.invalidateConnectionScopedState();
    }

    private readPasswordEpoch(): number {
        try {
            const value = Number(this.storage.getItem(passwordEpochKey));
            return Number.isInteger(value) && value >= 0 ? value : 0;
        }
        catch {
            return 0;
        }
    }

    private loadDetectionCache(): void {
        try {
            const raw = this.storage.getItem(detectionCacheKey);
            if (!raw)
                return;
            const cache = sanitizeDetectionCache(JSON.parse(raw));
            if (!cache) {
                this.removeStorageItem(detectionCacheKey);
                return;
            }
            this.cachedFingerprint = cache.fingerprint;
            this.cachedConnection = cache.connection;
            if (cache.rawCapability)
                this.cachedRawCapability = parseCapability(cache.rawCapability);
            this.cachedPresets = cache.presets || [];
            this.cachedTours = cache.tours || [];
            this.cachedParkConfig = cache.parkConfig;
            this.parkConfigLoaded = !!cache.parkConfig;
            this.cachedDeviceInfo = cache.deviceInfo;
            this.lastDetectionAt = cache.detectedAt;
            this.cachedUnsupported = cache.state === 'unsupported';
            if (cache.state === 'unsupported')
                this.cachedRawCapability = undefined;
        }
        catch {
            // A corrupt cache must never prevent the mixin from starting.
            this.cachedRawCapability = undefined;
            this.cachedPresets = [];
            this.cachedTours = [];
            this.cachedParkConfig = undefined;
            this.parkConfigLoaded = false;
            this.removeStorageItem(detectionCacheKey);
        }
    }

    private writeDetectionCache(state: 'ready' | 'unsupported'): void {
        if (!this.cachedFingerprint)
            return;
        try {
            const cache: DetectionCache = {
                version: detectionCacheVersion,
                fingerprint: this.cachedFingerprint,
                connection: this.cachedConnection,
                rawCapability: state === 'ready' ? this.cachedRawCapability?.raw : undefined,
                presets: state === 'ready' ? this.cachedPresets : [],
                tours: state === 'ready' ? this.cachedTours : [],
                parkConfig: state === 'ready' ? this.cachedParkConfig : undefined,
                parkConfigLoaded: state === 'ready' ? this.parkConfigLoaded : false,
                deviceInfo: this.cachedDeviceInfo,
                detectedAt: this.lastDetectionAt,
                state,
            };
            this.storage.setItem(detectionCacheKey, JSON.stringify(cache));
        }
        catch {
            // Cache failures are harmless; detection still works.
        }
    }

    private notify(): void {
        try {
            this.onStateChanged?.();
        }
        catch {
            // UI notification must never turn a camera/detection result into a
            // plugin failure.
        }
    }

    private async waitForCloseTransition(): Promise<void> {
        while (this.closePromise) {
            const transition = this.closePromise;
            await transition;
            if (this.closePromise === transition)
                break;
        }
    }

    private async ensureClient(): Promise<PtzController> {
        if (this.client && this.controller) {
            if (!this.connectionScopeInvalidated) {
                this.resettingConnection = false;
                return this.controller;
            }
            // The connection identity changed but the old controller is still
            // installed. Stop and close it before reading the new settings.
            await this.closeClientAndController(true);
        }

        await this.waitForCloseTransition();
        const generation = this.connectionGeneration;
        if (this.destroyed || generation !== this.connectionGeneration)
            throw new VigiError('stale-connection', 'config');

        const connection = await this.options.getConnection();
        // A close/stop transition may have started while settings were read.
        await this.waitForCloseTransition();
        if (this.destroyed || generation !== this.connectionGeneration)
            throw new VigiError('stale-connection', 'config');

        const fingerprint = connectionFingerprint(connection, this.readPasswordEpoch());
        const identity = connectionIdentity(connection);
        const hasUntiedCache = this.cachedFingerprint === undefined && (
            !!this.cachedRawCapability
            || this.cachedPresets.length > 0
            || this.cachedTours.length > 0
            || !!this.cachedParkConfig
            || !!this.cachedDeviceInfo
            || this.cachedUnsupported
        );
        if (hasUntiedCache || this.cachedFingerprint !== undefined && this.cachedFingerprint !== fingerprint) {
            this.invalidateConnectionScopedState(fingerprint, identity);
        }
        else {
            // First detection has no prior connection to invalidate. Preserve
            // a Home Preset the user configured before detection ran.
            this.cachedFingerprint = fingerprint;
            this.cachedConnection = identity;
        }

        const options = this.options.getControllerOptions();
        const client = this.options.createClient
            ? this.options.createClient(connection)
            : new VigiHttpApi({
                host: connection.host,
                port: connection.port,
                username: connection.username,
                password: connection.password,
                channel: connection.channel,
            });
        const controller = new PtzController({
            api: client,
            ...options,
            console: this.options.console,
        });

        if (this.destroyed || generation !== this.connectionGeneration || this.closePromise) {
            controller.dispose();
            client.close();
            throw new VigiError('stale-connection', 'config');
        }

        this.client = client;
        this.controller = controller;
        this.controllerGeneration = generation;
        this.connectionScopeInvalidated = false;
        this.resettingConnection = false;
        // The cache now provably belongs to the resolved connection (or was
        // cleared above because it did not). Only now may cached preset/tour/
        // park values be shown or used for a write.
        this.cacheTrusted = true;
        return controller;
    }

    detect(force = false): Promise<void> {
        return this.startDetection(force);
    }

    private startDetection(force: boolean, resetToken?: number): Promise<void> {
        if (this.destroyed)
            return Promise.resolve();
        if (this.detectionPromise)
            return this.detectionPromise;
        if (!force && this.detectionState === 'unsupported')
            return Promise.resolve();
        if (!force && this.lastDetectionAt && Date.now() - this.lastDetectionAt < 1000)
            return Promise.resolve();

        this.clearRedetectTimer();
        if (force && resetToken === undefined)
            this.cancelClientReset();
        // A forced re-detect after a failure is a re-verification: cached ids
        // must be hidden before the first await, not after the camera answers.
        // A successful run restores trust in runDetection().
        if (force && (this.detectionState === 'error' || this.lastDetectionFailureKind))
            this.cacheTrusted = false;
        this.detectionState = 'detecting';
        this.lastErrorText = undefined;
        if (force)
            this.lastLogKey = undefined;
        this.notify();

        const generation = this.connectionGeneration;
        const token = ++this.detectionToken;
        const run = this.runDetection(generation, token);
        const tracked = run.catch(error => {
            if (!this.isCurrentDetection(token, generation))
                return;
            this.detectionState = 'error';
            this.lastErrorText = describeVigiError(error);
            this.lastDetectionAt = Date.now();
            this.logDetection('unexpected', 'error', `TP-Link PTZ detection crashed: ${this.lastErrorText}`, error);
        }).finally(() => {
            if (this.detectionPromise === tracked)
                this.detectionPromise = undefined;
            if (token === this.detectionToken && this.detectionState === 'detecting') {
                // A stale/interrupted detection must not leave the UI stuck on
                // "Detecting camera capability…".
                this.detectionState = 'unknown';
                this.lastErrorText = 'Detection was interrupted before it completed.';
                this.lastDetectionAt = Date.now();
            }
            this.notify();
        });
        this.detectionPromise = tracked;
        return tracked;
    }

    private isCurrentDetection(token: number, generation: number): boolean {
        return !this.destroyed && token === this.detectionToken && generation === this.connectionGeneration;
    }

    private async runDetection(generation: number, token: number): Promise<void> {
        let controller: PtzController;
        try {
            controller = await this.ensureClient();
        }
        catch (error) {
            if (!this.isCurrentDetection(token, generation))
                return;
            if (error instanceof VigiError && error.message === 'stale-connection')
                return;
            const message = describeVigiError(error);
            this.detectionState = 'unconfigured';
            this.lastErrorText = message;
            this.lastDetectionAt = Date.now();
            this.logDetection('unconfigured', 'warn', `TP-Link PTZ is not configured: ${message}`, error);
            return;
        }

        if (!this.isCurrentDetection(token, generation))
            return;

        const result = await controller.detect();
        if (!this.isCurrentDetection(token, generation))
            return;

        this.lastDetectionAt = controller.getLastDetectionAt() || Date.now();
        this.lastErrorText = result.error;

        if (result.state === 'ready') {
            const optional = controller.getOptionalErrors();
            this.detectionState = 'ready';
            // ensureClient() verified this connection (or reused the already
            // verified controller). The camera answered detection, so cached
            // and controller lists are safe to display again. A retired
            // detection that finishes during a manual retry must not restore
            // trust before the retry has reconnected and verified.
            if (!this.trustSuspended)
                this.cacheTrusted = true;
            this.cachedUnsupported = false;
            this.lastDetectionFailureKind = undefined;
            this.lastCommandErrorKey = undefined;
            this.cachedRawCapability = controller.getRawCapability();
            const raw = controller.getRawCapability();
            if (!raw?.presets || optional.some(entry => entry.startsWith('presets:'))) {
                // A successful list read is authoritative; a failed read keeps
                // the same-camera cached names only when the capability still
                // advertises presets.
                if (!raw?.presets)
                    this.cachedPresets = [];
                else if (!this.cachedPresets.length)
                    this.cachedPresets = controller.getPresets();
            }
            else {
                this.cachedPresets = controller.getPresets();
            }
            if (!raw?.tours)
                this.cachedTours = [];
            else if (!optional.some(entry => entry.startsWith('tours:')))
                this.cachedTours = controller.getTours();

            if (!raw?.park) {
                this.cachedParkConfig = undefined;
                this.parkConfigLoaded = false;
            }
            else if (controller.isParkConfigLoaded()) {
                this.cachedParkConfig = controller.getParkConfig();
                this.parkConfigLoaded = !!this.cachedParkConfig;
            }
            // Else: keep the last known park config for this same connection
            // (for example the camera went offline during an optional read).

            this.cachedDeviceInfo = controller.getDeviceInfo() ?? this.cachedDeviceInfo;
            if (result.status)
                this.lastStatusText = formatStatus(result.status);
            this.writeDetectionCache('ready');
            let summary = '';
            try {
                summary = this.options.getCapabilitySummary?.() || '';
            }
            catch {
                summary = '';
            }
            this.logDetection(
                'ready',
                'log',
                `TP-Link PTZ detected: ${this.getDeviceInfo()?.model || 'VIGI camera'}${this.getDeviceInfo()?.firmware ? ` ${this.getDeviceInfo()?.firmware}` : ''}${summary ? ` (${summary})` : ''}.`,
            );
            if (optional.length) {
                let verbose = false;
                try {
                    verbose = this.options.logOptionalReadFailures?.() === true;
                }
                catch {
                    verbose = false;
                }
                if (verbose)
                    this.log('warn', `TP-Link PTZ: some optional reads failed: ${optional.join('; ')}`);
            }
        }
        else if (result.state === 'unsupported') {
            this.detectionState = 'unsupported';
            this.cachedUnsupported = true;
            this.lastDetectionFailureKind = 'unsupported';
            this.cachedRawCapability = undefined;
            this.cachedPresets = [];
            this.cachedTours = [];
            this.cachedParkConfig = undefined;
            this.parkConfigLoaded = false;
            this.parkDirty = false;
            this.lastStatusText = undefined;
            this.cachedDeviceInfo = controller.getDeviceInfo() ?? this.cachedDeviceInfo;
            this.writeDetectionCache('unsupported');
            this.logDetection(
                'unsupported',
                'warn',
                `TP-Link PTZ: ${result.error || 'the camera reports no PTZ support; controls disabled.'}`,
            );
        }
        else {
            this.detectionState = 'error';
            this.lastDetectionFailureKind = result.errorKind || 'transport';
            this.logDetection(
                'error',
                'warn',
                `TP-Link PTZ detection failed: ${result.error || 'unknown error'}`,
            );
        }
    }

    private async ensureControllerForCommand(): Promise<PtzController> {
        if (this.connectionScopeInvalidated) {
            if (this.controller || this.client) {
                // Stop the previous camera before any command can be sent with
                // the new connection's settings.
                await this.closeClientAndController(true);
            }
        }
        else if (this.controller && this.detectionState === 'ready') {
            return this.controller;
        }

        const initial = this.detectionState;
        if (initial === 'unconfigured')
            throw new VigiError(this.lastErrorText || 'VIGI PTZ is not configured.', 'config');
        if (initial === 'unsupported')
            throw new VigiError(this.lastErrorText || 'The camera reports no PTZ support.', 'unsupported');

        // An error state is never retried automatically from a PTZ command.
        // Repeated commands after a wrong password or bad host must not produce
        // repeated login attempts. Recovery is via Retry Detection, a settings
        // change, or the single re-detect scheduled after a command failure.
        if (initial === 'error') {
            const kind = this.lastDetectionFailureKind || 'transport';
            throw new VigiError(
                this.lastErrorText || 'PTZ detection failed. Use Retry Detection after fixing the camera settings.',
                kind === 'auth' ? 'auth' : kind === 'config' ? 'config' : 'transport',
            );
        }

        if (this.detectionPromise) {
            await this.detectionPromise;
            const afterDetection = this.detectionState;
            if (this.controller && afterDetection === 'ready')
                return this.controller;
            throw this.commandStateError(afterDetection);
        }

        // Unknown means no detection has run yet (for example auto-detect off).
        // A command may start that first detection.
        await this.detect(true);
        const finalState = this.detectionState;
        if (this.controller && finalState === 'ready')
            return this.controller;

        throw this.commandStateError(finalState);
    }

    private commandStateError(state: MixinDetectionState): VigiError {
        if (state === 'unsupported')
            return new VigiError(this.lastErrorText || 'The camera reports no PTZ support.', 'unsupported');
        if (state === 'unconfigured')
            return new VigiError(this.lastErrorText || 'VIGI PTZ is not configured.', 'config');
        if (state === 'error') {
            const kind = this.lastDetectionFailureKind;
            return new VigiError(
                this.lastErrorText || 'PTZ detection failed.',
                kind === 'auth' ? 'auth' : kind === 'config' ? 'config' : 'transport',
            );
        }
        return new VigiError(this.lastErrorText || 'PTZ detection failed.', 'transport');
    }

    private assertActionTarget(controller: PtzController, entryGeneration: number): void {
        // The resolved controller must still be the installed one. If the
        // connection generation moved during resolution, the replacement must
        // itself be installed under the new generation; a concurrent close
        // (no controller or an old controller) is rejected.
        const connectionChanged = entryGeneration !== this.connectionGeneration;
        if (this.connectionScopeInvalidated
            || this.destroyed
            || controller !== this.controller
            || connectionChanged && this.controllerGeneration !== this.connectionGeneration) {
            throw new VigiActionCancelledError(
                'The camera connection changed before the action could run. Press Retry Detection and try again.',
            );
        }
    }

    private assertNotRetrying(): void {
        if (this.retryInProgress) {
            throw new VigiError(
                'The camera connection is being re-verified. Wait for Retry Detection to finish before sending a command.',
                'config',
            );
        }
    }

    private isIntentionalResetError(error: unknown): boolean {
        return error instanceof VigiActionCancelledError
            || (this.connectionScopeInvalidated || this.resettingConnection)
            && error instanceof VigiError
            && error.kind === 'config';
    }

    private isCurrentAction(controller: PtzController, generation: number): boolean {
        return !this.destroyed && !this.connectionScopeInvalidated && !this.retryInProgress
            && generation === this.connectionGeneration && controller === this.controller;
    }

    async command(command: PtzCommand): Promise<void> {
        const stop = isPtzStopCommand(command);
        if (!stop)
            this.assertNotRetrying();
        const generation = this.connectionGeneration;
        // Do not log in/re-detect merely to release a camera we never moved.
        // Existing controllers can still stop during failed detection/retry.
        const controller = stop
            ? (this.connectionScopeInvalidated ? undefined : this.controller)
            : await this.ensureControllerForCommand();
        if (!controller)
            return;
        this.assertActionTarget(controller, generation);
        const actionGeneration = this.connectionGeneration;
        const guard = () => {
            if (!stop)
                this.assertNotRetrying();
            this.assertActionTarget(controller, actionGeneration);
        };
        try {
            await controller.command(command, guard);
            guard();
            this.lastErrorText = undefined;
            this.lastCommandErrorKey = undefined;
            this.lastActionFailure = undefined;
        }
        catch (error) {
            const message = describeVigiError(error);
            if (this.isCurrentAction(controller, actionGeneration)) {
                if (!this.isIntentionalResetError(error))
                    this.lastErrorText = message;
                this.logCommandFailure(message, error);
                await this.handleCurrentActionFailure(error);
            }
            if (error instanceof VigiActionCancelledError)
                throw error;
            throw new Error(message);
        }
        this.notify();
    }

    async withController<T>(action: (controller: PtzController, guard: () => void) => Promise<T>): Promise<T> {
        this.assertNotRetrying();
        const generation = this.connectionGeneration;
        const controller = await this.ensureControllerForCommand();
        this.assertActionTarget(controller, generation);
        const actionGeneration = this.connectionGeneration;
        const guard = () => {
            this.assertNotRetrying();
            this.assertActionTarget(controller, actionGeneration);
        };
        guard();
        try {
            const result = await action(controller, guard);
            guard();
            this.lastErrorText = undefined;
            this.lastActionFailure = undefined;
            this.refreshCachedListsFromController();
            this.notify();
            return result;
        }
        catch (error) {
            const message = describeVigiError(error);
            if (this.isCurrentAction(controller, actionGeneration)) {
                if (!this.isIntentionalResetError(error))
                    this.lastErrorText = message;
                await this.handleCurrentActionFailure(error);
                this.notify();
            }
            throw error;
        }
    }

    async refreshStatus(): Promise<VigiPtzStatus> {
        return this.withController(async (controller, guard) => {
            const status = await controller.refreshStatus();
            guard();
            this.lastStatusText = formatStatus(status);
            return status;
        });
    }

    private async handleCurrentActionFailure(error: unknown): Promise<void> {
        const handling = this.handleCommandFailure(error);
        const generation = this.connectionGeneration;
        await handling;
        if (!this.destroyed && !this.connectionScopeInvalidated && !this.retryInProgress
            && generation === this.connectionGeneration && !(error instanceof VigiActionCancelledError)) {
            this.lastActionFailure = {
                error,
                generation,
                controller: this.controller,
                state: this.detectionState,
            };
        }
    }

    private async handleCommandFailure(error: unknown): Promise<void> {
        if (error instanceof VigiError
            && (error.kind === 'auth' || error.kind === 'transport' || error.authLike)) {
            this.detectionState = 'error';
            this.lastDetectionFailureKind = error.authLike && error.kind === 'camera' ? 'auth' : error.kind;
            // Hide cached ids before the close/stop transition awaits.
            this.cacheTrusted = false;
            this.notify();
            const close = this.closeClientAndController(true);
            const generation = this.connectionGeneration;
            await close;
            if (this.destroyed || generation !== this.connectionGeneration)
                return;
            this.scheduleRedetect();
            this.notify();
            return;
        }

        if (error instanceof VigiError
            && (error.kind === 'unsupported' || error.code === -40106)) {
            // A single command can be rejected with -40106 even when the
            // camera model supports PTZ (unsupported comm/subkey). Perform the
            // same best-effort stop/close, but do not wipe the capability or
            // cached preset/tour/park lists. The next command re-detects and
            // either confirms the camera is unsupported or recovers cleanly.
            this.lastErrorText = describeVigiError(error);
            this.lastDetectionFailureKind = undefined;
            this.cacheTrusted = false;
            this.notify();
            const close = this.closeClientAndController(true);
            const generation = this.connectionGeneration;
            await close;
            if (this.destroyed || generation !== this.connectionGeneration)
                return;
            this.detectionState = 'unknown';
            this.notify();
        }
    }

    private refreshCachedListsFromController(): void {
        const controller = this.controller;
        if (!controller)
            return;
        this.cachedRawCapability = controller.getRawCapability() || this.cachedRawCapability;
        const errors = controller.getOptionalErrors();
        const controllerPresets = controller.getPresets();
        const controllerTours = controller.getTours();
        const raw = controller.getRawCapability();
        // Once the controller has a list for this connection, its list is
        // authoritative even if a later refresh failed: a successful
        // delete/rename/update is applied locally and must not linger as a
        // stale cached id. Only a controller whose initial read failed (list
        // unknown) falls back to the same-camera cache.
        if (!raw?.presets) {
            this.cachedPresets = [];
        }
        else if (!errors.some(entry => entry.startsWith('presets:')) || controller.isPresetListKnown()) {
            this.cachedPresets = controllerPresets;
        }
        else if (controller.wasPresetListMutated()) {
            // Explicit-id save with an unknown list: keep the same-camera
            // cached names but merge the entry the camera just accepted.
            const merged = new Map<string, VigiPreset>();
            for (const preset of this.cachedPresets)
                merged.set(preset.id, preset);
            for (const preset of controllerPresets)
                merged.set(preset.id, preset);
            this.cachedPresets = [...merged.values()].sort((a, b) => {
                const an = Number(a.id);
                const bn = Number(b.id);
                return Number.isFinite(an) && Number.isFinite(bn) ? an - bn : a.id.localeCompare(b.id);
            });
        }

        if (!raw?.tours) {
            this.cachedTours = [];
        }
        else if (!errors.some(entry => entry.startsWith('tours:')) || controller.isTourListKnown()) {
            this.cachedTours = controllerTours;
        }

        if (!raw?.park) {
            this.cachedParkConfig = undefined;
            this.parkConfigLoaded = false;
        }
        else if (controller.isParkConfigLoaded()) {
            this.cachedParkConfig = controller.getParkConfig();
            this.parkConfigLoaded = !!this.cachedParkConfig;
        }

        this.cachedDeviceInfo = controller.getDeviceInfo() ?? this.cachedDeviceInfo;
        if (this.detectionState === 'ready')
            this.writeDetectionCache('ready');
    }

    async retryDetection(): Promise<void> {
        this.cancelClientReset();
        this.clearRedetectTimer();
        // This is a re-verification of the connection. Hide cached preset/tour
        // ids and reject writes *before* the first await (including the
        // best-effort stop in closeClientAndController). Otherwise the UI can
        // show or submit an old camera's ids during the stop window.
        this.cacheTrusted = false;
        this.retryInProgress = true;
        this.trustSuspended = true;
        this.notify();
        try {
            if (this.detectionPromise)
                await this.detectionPromise.catch(() => {
                    // The forced retry below replaces the interrupted run.
                });
            await this.closeClientAndController(true);
            this.detectionState = 'unknown';
            this.lastErrorText = undefined;
            this.lastDetectionFailureKind = undefined;
            // The old run has finished and been closed. The fresh detection is
            // now the only run allowed to restore trust.
            this.trustSuspended = false;
            await this.detect(true);
        }
        finally {
            this.trustSuspended = false;
            this.retryInProgress = false;
        }
    }

    scheduleClientReset(delayMs: number): void {
        this.clearRedetectTimer();
        if (this.destroyed)
            return;

        const token = ++this.clientResetToken;
        if (this.clientResetTimer) {
            clearTimeout(this.clientResetTimer);
            this.clientResetTimer = undefined;
        }

        // Close immediately so a command arriving during the debounce cannot
        // use the old host/password/timeouts. The close includes a best-effort
        // stop and gates new connections until it completes.
        this.resettingConnection = true;
        this.cacheTrusted = false;
        void this.closeClientAndController(true);
        this.detectionState = 'unknown';
        this.lastErrorText = undefined;
        this.lastDetectionFailureKind = undefined;
        this.notify();

        this.clientResetTimer = setTimeout(async () => {
            this.clientResetTimer = undefined;
            if (!this.isCurrentReset(token))
                return;
            if (this.detectionPromise)
                await this.detectionPromise.catch(() => {
                    // The in-flight detection was interrupted by the settings
                    // change; the fresh detection below reports the new state.
                });
            if (!this.isCurrentReset(token))
                return;
            if (this.destroyed)
                return;
            // A command in the debounce window may have already reconnected
            // with the new settings. Do not tear that fresh client down, and
            // mark the reset as settled so later reset-induced errors are not
            // suppressed indefinitely.
            if (this.detectionState === 'ready' && this.client && this.controller) {
                this.resettingConnection = false;
                return;
            }
            await this.closeClientAndController(true);
            if (!this.isCurrentReset(token))
                return;
            if (this.destroyed)
                return;
            this.detectionState = 'unknown';
            this.lastErrorText = undefined;
            try {
                // This reset owns the token; unlike a public forced detect it
                // must not cancel itself before its completion check.
                await this.startDetection(true, token);
            }
            finally {
                if (this.isCurrentReset(token))
                    this.resettingConnection = false;
            }
        }, delayMs);
        this.clientResetTimer.unref?.();
    }

    private isCurrentReset(token: number): boolean {
        return !this.destroyed && token === this.clientResetToken;
    }

    private cancelClientReset(): void {
        this.clientResetToken++;
        this.resettingConnection = false;
        if (this.clientResetTimer) {
            clearTimeout(this.clientResetTimer);
            this.clientResetTimer = undefined;
        }
    }

    private scheduleRedetect(): void {
        if (this.destroyed)
            return;
        let enabled = true;
        try {
            enabled = this.options.shouldRedetect?.() !== false;
        }
        catch {
            enabled = true;
        }
        if (!enabled)
            return;
        let delay = 10_000;
        try {
            delay = Math.max(1000, Number(this.options.getRedetectDelayMs?.()) || 10_000);
        }
        catch {
            delay = 10_000;
        }
        this.clearRedetectTimer();
        this.redetectTimer = setTimeout(() => {
            this.redetectTimer = undefined;
            if (this.destroyed)
                return;
            try {
                if (this.options.shouldRedetect?.() === false)
                    return;
            }
            catch {
                // Fall through and retry.
            }
            void this.detect(true);
        }, delay);
        this.redetectTimer.unref?.();
    }

    clearRedetectTimer(): void {
        if (this.redetectTimer)
            clearTimeout(this.redetectTimer);
        this.redetectTimer = undefined;
    }

    closeClientAndController(stopFirst = false): Promise<void> {
        this.connectionGeneration++;
        const controller = this.controller;
        const client = this.client;
        this.controller = undefined;
        this.client = undefined;

        const close = async () => {
            if (stopFirst && controller)
                await this.bestEffortStop(controller);
            try {
                controller?.dispose();
            }
            catch {
                // Disposal is best-effort.
            }
            try {
                client?.close();
            }
            catch {
                // Closing the socket is best-effort.
            }
        };

        const previous = this.closePromise;
        const transition = previous ? previous.then(close, close) : close();
        // close() never rejects, but keep the tracked promise non-throwing so
        // a waiter can never inherit an unhandled rejection.
        const tracked = transition.then(() => undefined, () => undefined);
        this.closePromise = tracked;
        tracked.then(() => {
            if (this.closePromise === tracked)
                this.closePromise = undefined;
        });
        return tracked;
    }

    private async bestEffortStop(controller: PtzController, timeoutMs = 1500): Promise<void> {
        await new Promise<void>(resolve => {
            let finished = false;
            const finish = () => {
                if (finished)
                    return;
                finished = true;
                clearTimeout(timer);
                resolve();
            };
            const timer = setTimeout(finish, timeoutMs);
            timer.unref?.();
            // Cleanup may refresh an expired token, but it must not submit a
            // password that the camera already rejected.
            controller.forceStop({ retryRejectedLogin: false }).then(finish, finish);
        });
    }

    private logDetection(key: string, level: 'log' | 'warn' | 'error', message: string, error?: unknown): void {
        const combined = `detect:${key}:${message}`;
        if (this.lastLogKey === combined)
            return;
        this.lastLogKey = combined;
        this.log(level, message, error);
    }

    private logCommandFailure(message: string, error: unknown): void {
        const key = `command:${message}`;
        if (this.lastCommandErrorKey === key)
            return;
        this.lastCommandErrorKey = key;
        this.log('warn', `TP-Link PTZ command failed: ${message}`, error);
    }

    private log(level: 'log' | 'warn' | 'error', message: string, error?: unknown): void {
        if (this.options.log) {
            this.options.log(level, message, error);
            return;
        }
        this.options.console[level](message);
    }

    async dispose(): Promise<void> {
        this.destroyed = true;
        this.detectionToken++;
        this.clientResetToken++;
        this.clearRedetectTimer();
        if (this.clientResetTimer) {
            clearTimeout(this.clientResetTimer);
            this.clientResetTimer = undefined;
        }
        // A release must not wait for the full HTTP timeout when the camera is
        // offline. Give the stop a short best-effort window; the camera's
        // continuous-move timeout is the final safety net.
        await this.closeClientAndController(true);
    }
}
