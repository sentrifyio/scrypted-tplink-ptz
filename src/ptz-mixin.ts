import sdk, {
    DeviceProvider,
    MixinProvider,
    PanTiltZoom,
    PanTiltZoomCapabilities,
    PanTiltZoomCommand,
    ScryptedDeviceBase,
    ScryptedDeviceType,
    ScryptedInterface,
    Setting,
    Settings,
    SettingValue,
    VideoCamera,
    WritableDeviceState,
} from '@scrypted/sdk';
import { SettingsMixinDeviceBase, SettingsMixinDeviceOptions } from '@scrypted/sdk/settings-mixin';
import { StorageSettings } from '@scrypted/sdk/storage-settings';
import { PtzController, PtzFeatureToggles, PtzProfile, applyProfile as applyPtzProfile } from './ptz-controller';
import { VigiActionCancelledError, VigiError, describeVigiError } from './vigi-error';
import {
    VigiPtzCapability,
    emptyPtzCapability,
} from './vigi-types';
import { VigiHttpApi } from './vigi-http-api';
import { cameraWriteGateMessage, cameraWriteKeys, cameraWriteNotReadyMessage, isStorageOnlySetting, parkDirtyFieldByKey, parkDirtyKeys, profileChoices, profileFromLabel, profileLabels } from './ptz-settings';
import {
    detectCameraConnection,
    parkSettingsFromConfig,
    parseTourControlId,
    resolveConnectionSettings,
    splitHostPort,
} from './ptz-utils';
import {
    PtzSession,
    PtzSessionControllerOptions,
    homePresetKey,
    parkActionIdKey,
    parkEnabledKey,
    parkModeKey,
    parkTimeKey,
} from './ptz-session';



export class TpLinkPtzMixin extends SettingsMixinDeviceBase<VideoCamera & Settings> implements PanTiltZoom {
    declare ptzCapabilities: PanTiltZoomCapabilities;

    storageSettings = new StorageSettings(this, {
        host: {
            subgroup: 'Connection',
            title: 'Host',
            placeholder: 'Use camera IP',
            description: 'Optional override. Leave empty to use the mixed camera IP, host, address, or RTSP URL host.',
        },
        username: {
            subgroup: 'Connection',
            title: 'Username',
            placeholder: 'Use camera username',
            description: 'Optional override. The VIGI local API normally requires the admin account.',
        },
        password: {
            subgroup: 'Connection',
            title: 'Admin Password',
            type: 'password',
            placeholder: 'Use camera password',
            description: 'Optional override. Leave empty to use the mixed camera password.',
        },
        port: {
            subgroup: 'Connection',
            title: 'HTTPS Port',
            type: 'integer',
            defaultValue: 443,
            range: [1, 65535],
            description: 'VIGI web/API port. The verified cameras use 443 with a self-signed certificate.',
        },
        channel: {
            subgroup: 'Connection',
            title: 'Channel',
            type: 'integer',
            defaultValue: 0,
            range: [0, 256],
            description: '0 for a standalone camera. Non-zero values are sent for NVR channels.',
        },
        profile: {
            subgroup: 'Feature Set',
            title: 'Feature Set',
            choices: profileChoices,
            defaultValue: profileLabels.auto,
            description: 'Auto uses the camera capability. C540-W and Pan/Tilt only are explicit limits. Custom exposes individual toggles. Disabled hides all PTZ control.',
        },
        enablePan: {
            subgroup: 'Feature Set',
            title: 'Pan',
            type: 'boolean',
            defaultValue: true,
            description: 'Only used with the Custom feature set.',
        },
        enableTilt: {
            subgroup: 'Feature Set',
            title: 'Tilt',
            type: 'boolean',
            defaultValue: true,
            description: 'Only used with the Custom feature set.',
        },
        enableZoom: {
            subgroup: 'Feature Set',
            title: 'Zoom',
            type: 'boolean',
            defaultValue: true,
            description: 'Only used with the Custom feature set. Hidden when the camera has no zoom.',
        },
        enablePresets: {
            subgroup: 'Feature Set',
            title: 'Presets',
            type: 'boolean',
            defaultValue: true,
            description: 'Only used with the Custom feature set.',
        },
        enableTours: {
            subgroup: 'Feature Set',
            title: 'Tours',
            type: 'boolean',
            defaultValue: true,
            description: 'Only used with the Custom feature set.',
        },
        enablePark: {
            subgroup: 'Feature Set',
            title: 'Park',
            type: 'boolean',
            defaultValue: true,
            description: 'Only used with the Custom feature set.',
        },
        enableCalibration: {
            subgroup: 'Feature Set',
            title: 'Calibration',
            type: 'boolean',
            defaultValue: true,
            description: 'Only used with the Custom feature set.',
        },
        enableHome: {
            subgroup: 'Feature Set',
            title: 'Native Home',
            type: 'boolean',
            defaultValue: true,
            description: 'Only used with the Custom feature set. C540-W has no native home position.',
        },
        enableAbsolute: {
            subgroup: 'Feature Set',
            title: 'Absolute Movement',
            type: 'boolean',
            defaultValue: true,
            description: 'Only used with the Custom feature set.',
        },
        enableRelative: {
            subgroup: 'Feature Set',
            title: 'Relative Movement',
            type: 'boolean',
            defaultValue: true,
            description: 'Only used with the Custom feature set.',
        },
        enableContinuous: {
            subgroup: 'Feature Set',
            title: 'Continuous Movement',
            type: 'boolean',
            defaultValue: true,
            description: 'Only used with the Custom feature set.',
        },
        defaultSpeed: {
            subgroup: 'Movement',
            title: 'Default Speed',
            type: 'number',
            defaultValue: 0.5,
            range: [0, 1],
            description: 'Used for absolute/relative moves when Scrypted does not send a speed. VIGI speed is normalized 0…1.',
        },
        continuousTimeoutMs: {
            subgroup: 'Movement',
            title: 'Continuous Timeout (ms)',
            type: 'integer',
            defaultValue: 2000,
            range: [100, 180000],
            description: 'Camera-side watchdog for continuous_move. The default is 2000 ms; the camera advertises a 180000 ms maximum/default. The local stop is scheduled after this timeout plus Stop Grace.',
        },
        stopGraceMs: {
            subgroup: 'Movement',
            title: 'Stop Grace (ms)',
            type: 'integer',
            defaultValue: 100,
            range: [0, 2000],
            description: 'Extra time before the plugin sends a local stop after the camera timeout.',
        },
        invertPan: {
            subgroup: 'Movement',
            title: 'Invert Pan',
            type: 'boolean',
            defaultValue: false,
            description: 'Reverse the pan direction if the camera is mounted opposite to Scrypted’s expectation.',
        },
        invertTilt: {
            subgroup: 'Movement',
            title: 'Invert Tilt',
            type: 'boolean',
            defaultValue: false,
            description: 'Reverse the tilt direction if the camera is mounted opposite to Scrypted’s expectation.',
        },
        homePreset: {
            subgroup: 'Movement',
            title: 'Home Preset',
            type: 'string',
            onGet: async () => ({ choices: this.getHomePresetChoices() }),
            mapGet: (value: unknown) => value ? this.presetLabel(value.toString()) || 'None' : 'None',
            mapPut: (_oldValue: unknown, value: unknown) => value === 'None' ? '' : this.resolvePresetChoice(value?.toString()),
            description: 'Used for Scrypted’s Home command when the camera has no native home position. Select a preset from the camera.',
        },
        autoDetect: {
            subgroup: 'Detection',
            title: 'Detect on Startup',
            type: 'boolean',
            defaultValue: true,
            description: 'Read the camera model, PTZ capability, presets, tours and status in the background when this mixin starts.',
        },
        redetectOnFailure: {
            subgroup: 'Detection',
            title: 'Re-detect After Connection Failure',
            type: 'boolean',
            defaultValue: true,
            description: 'After a failed PTZ command caused by a connection or session error, retry detection once.',
        },
        redetectDelayMs: {
            subgroup: 'Detection',
            title: 'Re-detect Delay (ms)',
            type: 'integer',
            defaultValue: 10000,
            range: [1000, 60000],
            description: 'Delay before the single automatic re-detection after a connection failure. Manual Retry Detection is always available.',
        },
        allowCameraWrites: {
            subgroup: 'Camera Writes',
            title: 'Allow Camera Writes',
            type: 'boolean',
            defaultValue: false,
            description: 'Required before preset/tour configuration writes and park/calibration actions are shown. Those actions change settings stored on the camera. PTZ movement, tour stop/pause, detection and status reads do not write settings.',
        },
        presetName: {
            subgroup: 'Camera Writes',
            title: 'Preset Name',
            description: 'Name for the new camera preset. Saving writes to the camera.',
        },
        presetId: {
            subgroup: 'Camera Writes',
            title: 'Preset ID (optional)',
            type: 'integer',
            defaultValue: 0,
            range: [0, 300],
            description: '0 selects the next free slot when the camera preset list is available. An existing id overwrites that preset’s stored position. If the list cannot be read, enter an explicit id. Saving writes to the camera.',
        },
        savePreset: {
            subgroup: 'Camera Writes',
            title: 'Save Current Position as Camera Preset',
            type: 'button',
            description: 'WRITES a preset to the camera using the current pan/tilt position.',
        },
        deletePreset: {
            subgroup: 'Camera Writes',
            title: 'Preset to Delete',
            type: 'string',
            onGet: async () => ({ choices: this.getPresetChoices() }),
            mapGet: (value: unknown) => this.presetLabel(value?.toString()) || '',
            mapPut: (_oldValue: unknown, value: unknown) => this.resolvePresetChoice(value?.toString()),
            description: 'Select a camera preset. The delete button writes the deletion to the camera.',
        },
        deletePresetButton: {
            subgroup: 'Camera Writes',
            title: 'Delete Selected Camera Preset',
            type: 'button',
            description: 'WRITES a preset deletion to the camera. This cannot be undone from Scrypted.',
        },
        renamePreset: {
            subgroup: 'Camera Writes',
            title: 'Preset to Rename',
            type: 'string',
            onGet: async () => ({ choices: this.getPresetChoices() }),
            mapGet: (value: unknown) => this.presetLabel(value?.toString()) || '',
            mapPut: (_oldValue: unknown, value: unknown) => this.resolvePresetChoice(value?.toString()),
            description: 'Select a camera preset. Renaming writes to the camera and is only available if the camera accepts set_preset with save_ptz disabled.',
        },
        renamePresetName: {
            subgroup: 'Camera Writes',
            title: 'New Preset Name',
            description: 'New name for the selected camera preset. Renaming writes to the camera.',
        },
        renamePresetButton: {
            subgroup: 'Camera Writes',
            title: 'Rename Selected Camera Preset',
            type: 'button',
            description: 'WRITES the new preset name to the camera.',
        },
        tourSelection: {
            subgroup: 'Camera Writes',
            title: 'Camera Tour',
            type: 'string',
            onGet: async () => ({ choices: this.getTourChoices() }),
            mapGet: (value: unknown) => this.tourLabel(value?.toString()) || 'None',
            mapPut: (_oldValue: unknown, value: unknown) => value === 'None' ? '' : this.resolveTourChoice(value?.toString()),
            description: 'Select a tour for the action below.',
        },
        tourAction: {
            subgroup: 'Camera Writes',
            title: 'Tour Action',
            choices: ['start', 'stop', 'pause'],
            defaultValue: 'start',
            description: 'WRITES a tour action to the camera when applied.',
        },
        applyTour: {
            subgroup: 'Camera Writes',
            title: 'Apply Camera Tour Action',
            type: 'button',
            description: 'WRITES the selected start/stop/pause action to the camera. A stop/pause for a tour that is not listed remains available in Tour Control.',
        },
        tourId: {
            subgroup: 'Tour Control',
            title: 'Tour ID',
            type: 'integer',
            defaultValue: 1,
            range: [1, 64],
            description: 'Tour number used by Tour Control (and by Apply Tour when the list is unavailable). Stop/pause are movement commands and do not require Allow Camera Writes.',
        },
        tourControlAction: {
            subgroup: 'Tour Control',
            title: 'Tour Control Action',
            choices: ['stop', 'pause'],
            defaultValue: 'stop',
            description: 'Stop or pause the tour. This is a movement command, not a camera configuration write.',
        },
        applyTourControl: {
            subgroup: 'Tour Control',
            title: 'Stop/Pause Camera Tour',
            type: 'button',
            description: 'Sends a stop or pause for the tour id. Used to stop a running patrol when tours are disabled, all axes are off, or the tour list could not be read.',
        },
        tourName: {
            subgroup: 'Camera Writes',
            title: 'Tour Name',
            description: 'Name for the selected tour. Saving writes to the camera.',
        },
        tourRecurringTimes: {
            subgroup: 'Camera Writes',
            title: 'Tour Recurring Times',
            type: 'integer',
            description: 'Optional recurring_times value. Saving writes to the camera.',
        },
        tourRecurringDuration: {
            subgroup: 'Camera Writes',
            title: 'Tour Recurring Duration',
            type: 'integer',
            description: 'Optional recurring_duration value, in the camera’s units. Saving writes to the camera.',
        },
        saveTour: {
            subgroup: 'Camera Writes',
            title: 'Save Camera Tour Name/Recurrence',
            type: 'button',
            description: 'WRITES the tour name and recurrence values to the camera. Tour spots are intentionally not editable here.',
        },
        parkEnabled: {
            subgroup: 'Camera Writes',
            title: 'Park Enabled',
            type: 'boolean',
            defaultValue: false,
            description: 'Park configuration is written to the camera by the save button.',
        },
        parkTime: {
            subgroup: 'Camera Writes',
            title: 'Park Time',
            type: 'integer',
            defaultValue: 30,
            range: [5, 720],
            description: 'Camera park time, 5…720. The exact unit is not independently verified; the VIGI UI treats it as minutes.',
        },
        parkMode: {
            subgroup: 'Camera Writes',
            title: 'Park Action',
            choices: ['preset', 'tour'],
            defaultValue: 'preset',
            description: 'Park action type. Writing this changes the camera configuration.',
        },
        parkActionId: {
            subgroup: 'Camera Writes',
            title: 'Park Action ID',
            type: 'integer',
            defaultValue: 1,
            range: [0, 300],
            description: 'Preset or tour id used by the park configuration. Writing this changes the camera configuration.',
        },
        savePark: {
            subgroup: 'Camera Writes',
            title: 'Save Park Configuration to Camera',
            type: 'button',
            description: 'WRITES enabled/time/action mode/action id to the camera.',
        },
        quickPark: {
            subgroup: 'Camera Writes',
            title: 'Park Now',
            type: 'button',
            description: 'WRITES a quick_park action to the camera.',
        },
        calibrate: {
            subgroup: 'Camera Writes',
            title: 'Calibrate PTZ',
            type: 'button',
            description: 'WRITES a calibration command. The camera moves through its full range and takes time. Do not use while the camera is being watched or recorded.',
        },
        statusRefresh: {
            subgroup: 'Detection',
            title: 'Refresh PTZ Status',
            type: 'button',
            description: 'Read-only: asks the camera for the current pan/tilt position and movement status.',
        },
        retryDetection: {
            subgroup: 'Detection',
            title: 'Retry Detection',
            type: 'button',
            description: 'Read-only: reconnects, re-reads the camera capability and refreshes the preset/tour lists. Use after fixing host, password or camera support.',
        },
        verboseLogging: {
            subgroup: 'Detection',
            title: 'Verbose Error Details',
            type: 'boolean',
            defaultValue: false,
            description: 'Include error names, codes and stack traces in plugin logs. Credentials, session tokens, nonces and camera keys are never logged.',
        },
        connectTimeoutMs: {
            subgroup: 'HTTP',
            title: 'Connect Timeout (ms)',
            type: 'integer',
            defaultValue: 15000,
            range: [1000, 60000],
            description: 'Time allowed to open the connection to the camera.',
        },
        readTimeoutMs: {
            subgroup: 'HTTP',
            title: 'Read Timeout (ms)',
            type: 'integer',
            defaultValue: 20000,
            range: [1000, 60000],
            description: 'Time allowed for the camera to finish responding.',
        },
        writeTimeoutMs: {
            subgroup: 'HTTP',
            title: 'Write Timeout (ms)',
            type: 'integer',
            defaultValue: 10000,
            range: [1000, 60000],
            description: 'Time allowed to send a request to the camera.',
        },
        requestRetries: {
            subgroup: 'HTTP',
            title: 'Transport Retries',
            type: 'integer',
            defaultValue: 3,
            range: [0, 5],
            description: 'Retries after connection/transport failures. Authentication errors are never retried.',
        },
        retryDelayMs: {
            subgroup: 'HTTP',
            title: 'Retry Base Delay (ms)',
            type: 'integer',
            defaultValue: 250,
            range: [0, 5000],
            description: 'Base delay for transport retries; doubles per attempt, capped at 2 s.',
        },
        detectionStatus: {
            subgroup: 'Detected',
            title: 'Detection',
            type: 'string',
            readonly: true,
            noStore: true,
            mapGet: () => this.getDetectionStatusText(),
        },
        detectedModel: {
            subgroup: 'Detected',
            title: 'Camera Model',
            type: 'string',
            readonly: true,
            noStore: true,
            mapGet: () => this.getDetectedModel() || 'Not detected',
        },
        detectedFirmware: {
            subgroup: 'Detected',
            title: 'Firmware',
            type: 'string',
            readonly: true,
            noStore: true,
            mapGet: () => this.getDetectedFirmware() || 'Not detected',
        },
        detectedCapabilities: {
            subgroup: 'Detected',
            title: 'Detected Capabilities',
            type: 'string',
            readonly: true,
            noStore: true,
            mapGet: () => this.getCapabilitySummary(),
        },
        lastDetection: {
            subgroup: 'Detected',
            title: 'Last Detection',
            type: 'string',
            readonly: true,
            noStore: true,
            mapGet: () => this.getLastDetectionText(),
        },
        lastStatus: {
            subgroup: 'Detected',
            title: 'Last PTZ Status',
            type: 'string',
            readonly: true,
            noStore: true,
            mapGet: () => this.session.getLastStatusText() || 'Not read yet',
        },
        lastError: {
            subgroup: 'Detected',
            title: 'Last Error',
            type: 'string',
            readonly: true,
            noStore: true,
            mapGet: () => this.session.getLastErrorText() || 'None',
        },
        optionalReadErrors: {
            subgroup: 'Detected',
            title: 'Optional Read Errors',
            type: 'string',
            readonly: true,
            noStore: true,
            mapGet: () => this.session.getOptionalErrors().join('; ') || 'None',
        },
        lastWrite: {
            subgroup: 'Camera Writes',
            title: 'Last Camera Write',
            type: 'string',
            readonly: true,
            noStore: true,
            mapGet: () => this.lastWriteText || 'None',
        },
    });

    private readonly mixinHideSettings = {
        hide: {
            enablePan: async () => !this.isCustomProfile() || !this.getRawCapability()?.pan,
            enableTilt: async () => !this.isCustomProfile() || !this.getRawCapability()?.tilt,
            enableZoom: async () => !this.isCustomProfile() || !this.getRawCapability()?.zoom,
            enablePresets: async () => !this.isCustomProfile() || !this.getRawCapability()?.presets,
            enableTours: async () => !this.isCustomProfile() || !this.getRawCapability()?.tours,
            enablePark: async () => !this.isCustomProfile() || !this.getRawCapability()?.park,
            enableCalibration: async () => !this.isCustomProfile() || !this.getRawCapability()?.calibrate,
            enableHome: async () => !this.isCustomProfile() || !this.getRawCapability()?.home,
            enableAbsolute: async () => !this.isCustomProfile() || !this.getRawCapability()?.absolute,
            enableRelative: async () => !this.isCustomProfile() || !this.getRawCapability()?.relative,
            enableContinuous: async () => !this.isCustomProfile() || !this.getRawCapability()?.continuous,
            defaultSpeed: async () => this.getProfile() === 'disabled',
            continuousTimeoutMs: async () => this.getProfile() === 'disabled',
            stopGraceMs: async () => this.getProfile() === 'disabled',
            invertPan: async () => this.getProfile() === 'disabled',
            invertTilt: async () => this.getProfile() === 'disabled',
            homePreset: async () => this.getProfile() === 'disabled' || !this.getCapability().presets || !this.getPresetSource().length,
            presetName: async () => !this.canCameraWrite() || !this.getCapability().presets,
            presetId: async () => !this.canCameraWrite() || !this.getCapability().presets,
            savePreset: async () => !this.canCameraWrite() || !this.getCapability().presets,
            deletePreset: async () => !this.canCameraWrite() || !this.getCapability().presets || !this.getPresetSource().length,
            deletePresetButton: async () => !this.canCameraWrite() || !this.getCapability().presets || !this.getPresetSource().length,
            renamePreset: async () => !this.canCameraWrite() || !this.getCapability().presets || !this.getPresetSource().length,
            renamePresetName: async () => !this.canCameraWrite() || !this.getCapability().presets || !this.getPresetSource().length,
            renamePresetButton: async () => !this.canCameraWrite() || !this.getCapability().presets || !this.getPresetSource().length,
            tourSelection: async () => !this.canCameraWrite()
                || !this.getRawCapability()?.tours
                || (this.getTourAction() === 'start' && (!this.getCapability().tours || !this.getTourSource().length)),
            tourAction: async () => !this.canCameraWrite() || !this.getRawCapability()?.tours,
            applyTour: async () => !this.canCameraWrite() || !this.getRawCapability()?.tours,
            tourId: async () => !this.getRawCapability()?.tours,
            tourControlAction: async () => !this.getRawCapability()?.tours,
            applyTourControl: async () => !this.getRawCapability()?.tours,
            tourName: async () => !this.canCameraWrite() || !this.getCapability().tours || !this.getTourSource().length,
            tourRecurringTimes: async () => !this.canCameraWrite() || !this.getCapability().tours || !this.getTourSource().length,
            tourRecurringDuration: async () => !this.canCameraWrite() || !this.getCapability().tours || !this.getTourSource().length,
            saveTour: async () => !this.canCameraWrite() || !this.getCapability().tours || !this.getTourSource().length,
            parkEnabled: async () => !this.canCameraWrite() || !this.getCapability().park,
            parkTime: async () => !this.canCameraWrite() || !this.getCapability().park,
            parkMode: async () => !this.canCameraWrite() || !this.getCapability().park,
            parkActionId: async () => !this.canCameraWrite() || !this.getCapability().park,
            savePark: async () => !this.canCameraWrite() || !this.getCapability().park || !this.session.canSavePark(),
            quickPark: async () => !this.canCameraWrite() || !this.getCapability().park,
            calibrate: async () => !this.canCameraWrite() || !this.getCapability().calibrate,
            statusRefresh: async () => this.session.getState() !== 'ready',
        },
    };

    private session!: PtzSession;
    private destroyed = false;
    private lastWriteText?: string;

    constructor(options: SettingsMixinDeviceOptions<VideoCamera & Settings>) {
        super(options);
        this.ptzCapabilities = { pan: false, tilt: false, zoom: false };
        this.storageSettings.options = this.mixinHideSettings;
        this.session = new PtzSession({
            storage: this.storage,
            getConnection: () => this.getConnectionSettings(),
            getControllerOptions: () => this.getControllerOptions(),
            getConnectionHint: () => {
                const host = this.storageSettings.values.host?.toString()?.trim();
                return {
                    host: host ? splitHostPort(host).host : undefined,
                    username: this.storageSettings.values.username?.toString()?.trim() || undefined,
                };
            },
            createClient: connection => new VigiHttpApi({
                ...connection,
                connectTimeoutMs: Number(this.storageSettings.values.connectTimeoutMs) || 15000,
                readTimeoutMs: Number(this.storageSettings.values.readTimeoutMs) || 20000,
                writeTimeoutMs: Number(this.storageSettings.values.writeTimeoutMs) || 10000,
                requestRetries: Number(this.storageSettings.values.requestRetries ?? 3),
                retryDelayMs: Number(this.storageSettings.values.retryDelayMs ?? 250),
            }),
            console: this.console,
            log: (level, message, error) => this.log(level, message, error),
            onStateChanged: () => this.syncFromSession(),
            shouldRedetect: () => this.storageSettings.values.redetectOnFailure !== false,
            getRedetectDelayMs: () => Number(this.storageSettings.values.redetectDelayMs) || 10000,
            logOptionalReadFailures: () => this.storageSettings.values.verboseLogging === true,
            getCapabilitySummary: () => this.getCapabilitySummary(),
        });
        this.syncFromSession();

        setTimeout(() => {
            if (this.destroyed)
                return;
            if (this.storageSettings.values.autoDetect !== false) {
                // The session already converts camera failures into a state.
                // This catch only protects the UI sync/storage path so a
                // plugin-host failure cannot become an unhandled rejection.
                void this.detect(true).catch(error => {
                    this.log('warn', 'TP-Link PTZ: startup detection sync failed.', error);
                });
            }
        }, 0);
    }

    private getControllerOptions(): PtzSessionControllerOptions {
        return {
            profile: this.getProfile(),
            toggles: this.getToggles(),
            defaultSpeed: Number(this.storageSettings.values.defaultSpeed ?? 0.5),
            continuousTimeoutMs: Number(this.storageSettings.values.continuousTimeoutMs ?? 2000),
            stopGraceMs: Number(this.storageSettings.values.stopGraceMs ?? 100),
            invertPan: this.storageSettings.values.invertPan === true,
            invertTilt: this.storageSettings.values.invertTilt === true,
            homePreset: this.getHomePresetId(),
        };
    }

    private syncFromSession(): void {
        if (!this.session)
            return;
        try {
            this.ptzCapabilities = this.capabilityFromSession();
            this.hydrateParkSettings();
            this.notifySettingsChanged();
        }
        catch (error) {
            // Storage, the Scrypted event bus or a partially released device
            // must not turn a detection/command result into an unhandled
            // rejection. The next settings refresh or command retries the UI
            // update.
            try {
                this.console.warn(`TP-Link PTZ: could not refresh settings state: ${error instanceof Error ? error.message : String(error)}`);
            }
            catch {
                // Logging is best-effort too.
            }
        }
    }

    private capabilityFromSession(): PanTiltZoomCapabilities {
        if (this.getProfile() === 'disabled' || this.session.getState() === 'unconfigured')
            return { pan: false, tilt: false, zoom: false, presets: {} };
        const controller = this.session.getController();
        if (controller && this.session.getState() === 'ready') {
            const capability = this.session.getScryptedCapabilities();
            if (capability.pan || capability.tilt || capability.zoom)
                return capability;
        }
        const cached = this.session.getCachedRawCapability();
        if (cached) {
            const capability = this.toScryptedCapabilities(applyPtzProfile(cached, this.getProfile(), this.getToggles()));
            // Cached pan/tilt/zoom booleans may remain for display, but cached
            // preset ids are actionable and require a verified ready
            // controller. Never publish them from the fallback path.
            capability.presets = {};
            return capability;
        }
        return { pan: false, tilt: false, zoom: false, presets: {} };
    }

    private isCustomProfile(): boolean {
        return this.getProfile() === 'custom';
    }

    private canWrite(): boolean {
        return this.storageSettings.values.allowCameraWrites === true;
    }

    /**
     * Camera-write UI/entry guard: the write gate plus a verified, ready
     * connection. This matches the session's assertCameraWriteReady().
     */
    private canCameraWrite(): boolean {
        return this.canWrite()
            && this.session.isConnectionTrusted()
            && this.session.getState() === 'ready';
    }

    private getProfile(): PtzProfile {
        return profileFromLabel(this.storageSettings.values.profile);
    }

    private getTourAction(): string {
        return this.storageSettings.values.tourAction?.toString() || 'start';
    }

    private getToggles(): PtzFeatureToggles {
        return {
            pan: this.storageSettings.values.enablePan !== false,
            tilt: this.storageSettings.values.enableTilt !== false,
            zoom: this.storageSettings.values.enableZoom !== false,
            presets: this.storageSettings.values.enablePresets !== false,
            tours: this.storageSettings.values.enableTours !== false,
            park: this.storageSettings.values.enablePark !== false,
            calibration: this.storageSettings.values.enableCalibration !== false,
            home: this.storageSettings.values.enableHome !== false,
            absolute: this.storageSettings.values.enableAbsolute !== false,
            relative: this.storageSettings.values.enableRelative !== false,
            continuous: this.storageSettings.values.enableContinuous !== false,
        };
    }

    private getRawCapability(): VigiPtzCapability | undefined {
        return this.session.getRawCapability();
    }

    private getCapability(): VigiPtzCapability {
        if (this.getProfile() === 'disabled' || this.session.getState() === 'unconfigured')
            return emptyPtzCapability();
        const controllerCapability = this.session.getControllerCapability();
        if (controllerCapability && (controllerCapability.pan || controllerCapability.tilt || controllerCapability.zoom))
            return controllerCapability;
        const cached = this.session.getCachedRawCapability();
        if (cached)
            return applyPtzProfile(cached, this.getProfile(), this.getToggles());
        return controllerCapability || emptyPtzCapability();
    }

    private getPresetSource() {
        return this.session.getPresetSource();
    }

    private getTourSource() {
        return this.session.getTourSource();
    }

    private presetLabel(value?: string): string {
        if (!value)
            return '';
        const preset = this.getPresetSource().find(entry => entry.id === String(value));
        return preset ? `${preset.id} = ${preset.name}` : '';
    }

    private getPresetChoices(): string[] {
        return this.getPresetSource().map(preset => `${preset.id} = ${preset.name}`);
    }

    private getHomePresetChoices(): string[] {
        return ['None', ...this.getPresetChoices()];
    }

    private resolvePresetChoice(value?: string): string {
        if (!value || value === 'None')
            return '';
        const separator = value.indexOf(' = ');
        return separator >= 0 ? value.substring(0, separator) : value;
    }

    private tourLabel(value?: string): string {
        if (!value)
            return '';
        const tour = this.getTourSource().find(entry => String(entry.id) === String(value));
        return tour ? `${tour.id} = ${tour.name}` : '';
    }

    private getTourChoices(): string[] {
        return ['None', ...this.getTourSource().map(tour => `${tour.id} = ${tour.name}`)];
    }

    private resolveTourChoice(value?: string): string {
        if (!value || value === 'None')
            return '';
        const separator = value.indexOf(' = ');
        return separator >= 0 ? value.substring(0, separator) : value;
    }

    private resolveTourId(): number {
        const selected = Number(this.resolveTourChoice(this.storageSettings.values.tourSelection?.toString()));
        if (Number.isInteger(selected) && selected > 0)
            return selected;
        const fallback = Number(this.storageSettings.values.tourId);
        if (Number.isInteger(fallback) && fallback > 0)
            return fallback;
        throw new Error('Select a tour or enter a tour id first.');
    }

    /**
     * Tour Control is independent of the write-gated Apply Tour selection.
     * Reading only its own Tour ID keeps Stop/Pause usable when the Camera
     * Writes selection is hidden or points at a different tour.
     */
    private resolveTourControlId(): number {
        const id = parseTourControlId(this.storageSettings.values.tourId);
        if (id === undefined)
            throw new Error('Enter a positive integer Tour ID in Tour Control first.');
        return id;
    }

    private getHomePresetId(): string | undefined {
        const raw = this.storage.getItem(homePresetKey);
        return raw || undefined;
    }

    private hydrateParkSettings(): void {
        const dirty = (field: 'enabled' | 'parkTime' | 'actionMode' | 'actionId') =>
            this.session.isParkFieldDirty(field);
        if (!this.session.isConnectionTrusted() || !this.session.isParkConfigLoaded()) {
            // Do not show values from a previous camera. These placeholders
            // are never used for Save Park: canSavePark() requires a verified
            // connection plus a loaded controller config (or every field
            // edited). Never overwrite a field the user already changed.
            if (!dirty('enabled'))
                this.storage.setItem(parkEnabledKey, 'false');
            if (!dirty('parkTime'))
                this.storage.setItem(parkTimeKey, '30');
            if (!dirty('actionMode'))
                this.storage.setItem(parkModeKey, 'preset');
            if (!dirty('actionId'))
                this.storage.setItem(parkActionIdKey, '1');
            return;
        }
        const park = this.session.getParkConfig();
        if (!park)
            return;
        const settings = parkSettingsFromConfig(park);
        // Hydrate each unedited field so a single edit does not leave the
        // remaining fields showing defaults.
        if (!dirty('enabled'))
            this.storage.setItem(parkEnabledKey, settings.parkEnabled ? 'true' : 'false');
        if (!dirty('parkTime'))
            this.storage.setItem(parkTimeKey, String(settings.parkTime));
        if (!dirty('actionMode'))
            this.storage.setItem(parkModeKey, settings.parkMode);
        if (!dirty('actionId'))
            this.storage.setItem(parkActionIdKey, String(settings.parkActionId));
    }

    private toScryptedCapabilities(capability: VigiPtzCapability): PanTiltZoomCapabilities {
        const presets: Record<string, string> = {};
        if (capability.presets) {
            for (const preset of this.getPresetSource()) {
                if (preset && typeof preset.id === 'string' && typeof preset.name === 'string')
                    presets[preset.id] = preset.name;
            }
        }
        return {
            pan: capability.pan,
            tilt: capability.tilt,
            zoom: capability.zoom,
            presets,
        };
    }

    private async getDetectedConnectionSettings() {
        try {
            const cameraSettings = await withTimeout(this.mixinDevice.getSettings(), 5000);
            return detectCameraConnection(cameraSettings);
        }
        catch {
            return {};
        }
    }

    private async getConnectionSettings() {
        const detected = await this.getDetectedConnectionSettings();
        return resolveConnectionSettings({
            host: this.storageSettings.values.host?.toString(),
            username: this.storageSettings.values.username?.toString(),
            password: this.storageSettings.values.password?.toString(),
            port: this.storageSettings.values.port,
            channel: this.storageSettings.values.channel,
        }, detected);
    }

    private applySettingsToController(): void {
        this.session.setControllerOptions(this.getControllerOptions());
        this.syncFromSession();
    }

    private notifySettingsChanged(): void {
        sdk.deviceManager.onMixinEvent(this.id, this, ScryptedInterface.Settings, null).catch(() => {
            // The device may be releasing; a failed UI refresh is harmless.
        });
    }

    async detect(force = false): Promise<void> {
        if (this.destroyed)
            return;
        await this.session.detect(force);
        this.syncFromSession();
    }

    async ptzCommand(command: PanTiltZoomCommand): Promise<void> {
        try {
            await this.session.command(command as any);
        }
        catch (error) {
            throw new Error(describeVigiError(error));
        }
        finally {
            this.syncFromSession();
        }
    }

    private log(level: 'log' | 'warn' | 'error', message: string, error?: unknown): void {
        let detail = '';
        if (error instanceof Error && this.storageSettings.values.verboseLogging === true && error.stack)
            detail = `\n${error.stack}`;
        this.console[level](`${message}${detail}`);
    }

    private withWriteController<T>(action: (controller: PtzController, guard: () => void) => Promise<T>): Promise<T> {
        return this.session.withController((controller, connectionGuard) => {
            const guard = () => {
                connectionGuard();
                if (!this.canWrite())
                    throw new VigiError(cameraWriteGateMessage, 'config');
                this.session.assertCameraWriteReady();
            };
            guard();
            return action(controller, guard);
        });
    }

    private async runWriteAction(label: string, action: (guard: () => void) => Promise<string | void>): Promise<void> {
        if (!this.canWrite())
            throw new Error(cameraWriteGateMessage);
        try {
            this.session.assertCameraWriteReady();
        }
        catch {
            throw new Error(cameraWriteNotReadyMessage);
        }
        const isCurrent = this.session.captureConnectionScope();
        const guard = () => {
            if (!isCurrent())
                throw new VigiActionCancelledError('The camera connection changed before the write completed.');
        };
        try {
            const detail = await action(guard);
            guard();
            this.session.setLastErrorText(undefined);
            this.lastWriteText = `${label}${detail ? `: ${detail}` : ''} at ${new Date().toISOString()}`;
            this.syncFromSession();
            this.console.log(`TP-Link PTZ: ${label} succeeded${detail ? ` (${detail})` : ''}.`);
        }
        catch (error) {
            const message = describeVigiError(error);
            if ((isCurrent() || this.session.isCurrentActionFailure(error)) && !(error instanceof VigiActionCancelledError)) {
                this.session.setLastErrorText(`${label}: ${message}`);
                this.lastWriteText = `${label} failed at ${new Date().toISOString()}: ${message}`;
                this.log('warn', `TP-Link PTZ: ${label} failed: ${message}`, error);
                this.syncFromSession();
            }
            throw new Error(`${label} failed: ${message}`);
        }
    }

    private async runReadAction(label: string, action: () => Promise<void>): Promise<void> {
        const isCurrent = this.session.captureConnectionScope();
        try {
            await action();
            if (isCurrent()) {
                this.session.setLastErrorText(undefined);
                this.syncFromSession();
            }
        }
        catch (error) {
            const message = describeVigiError(error);
            if ((isCurrent() || this.session.isCurrentActionFailure(error)) && !(error instanceof VigiActionCancelledError)) {
                this.session.setLastErrorText(`${label}: ${message}`);
                this.log('warn', `TP-Link PTZ: ${label} failed: ${message}`, error);
                this.syncFromSession();
            }
            throw new Error(`${label} failed: ${message}`);
        }
    }

    async getMixinSettings(): Promise<Setting[]> {
        const [settings, detected] = await Promise.all([
            this.storageSettings.getSettings(),
            this.getDetectedConnectionSettings().catch(() => undefined),
        ]);

        const detectedHost = detected?.host
            ? `${detected.host}${detected.port && detected.port !== 443 ? `:${detected.port}` : ''}`
            : undefined;

        for (const setting of settings) {
            if (setting.key === 'host' && detectedHost) {
                setting.placeholder = detectedHost;
                setting.description = `Optional override. Currently detected from the mixed camera as ${detectedHost}.`;
            }
            else if (setting.key === 'username' && detected?.username) {
                setting.placeholder = detected.username;
                setting.description = `Optional override. Currently detected from the mixed camera as ${detected.username}. The VIGI local API normally requires admin.`;
            }
            else if (setting.key === 'password' && detected?.password) {
                setting.placeholder = 'Using mixed camera password';
                setting.description = 'Optional override. A password was detected from the mixed camera settings and is used when this field is empty.';
            }
        }

        return settings;
    }

    async putMixinSetting(key: string, value: SettingValue): Promise<boolean | void> {
        if (this.destroyed)
            return false;

        if (cameraWriteKeys.has(key)) {
            if (!this.canWrite())
                throw new Error(cameraWriteGateMessage);
            // A camera write must target the verified, ready connection even
            // when the setting/key was reached directly (or a stale UI value
            // was submitted during Retry Detection).
            try {
                this.session.assertCameraWriteReady();
            }
            catch {
                throw new Error(cameraWriteNotReadyMessage);
            }
        }

        if (isStorageOnlySetting(key)) {
            await this.storageSettings.putSetting(key, value);
            if (parkDirtyKeys.has(key)) {
                // Mark only the field the user actually changed. A single edit
                // must not authorize plugin defaults for the other park fields.
                const field = parkDirtyFieldByKey[key];
                if (field)
                    this.session.markParkDirty(field);
                // Re-evaluate the Save Park visibility: all fields explicitly
                // edited can authorize a save even without a config read.
                this.notifySettingsChanged();
            }
            return false;
        }

        switch (key) {
            case 'retryDetection':
                await this.session.retryDetection();
                this.syncFromSession();
                return false;

            case 'statusRefresh':
                await this.runReadAction('Refresh PTZ status', async () => {
                    await this.session.refreshStatus();
                });
                return false;

            case 'savePreset':
                await this.runWriteAction('Save current position as camera preset', async () => {
                    const name = this.storageSettings.values.presetName?.toString() || '';
                    const requested = Number(this.storageSettings.values.presetId);
                    const result = await this.withWriteController((controller, guard) => controller.savePreset(
                        name,
                        Number.isFinite(requested) && requested > 0 ? requested : undefined,
                        guard,
                    ));
                    return `#${result.id} ${result.name}`;
                });
                return false;

            case 'deletePresetButton':
                await this.runWriteAction('Delete camera preset', async actionGuard => {
                    const id = this.resolvePresetChoice(this.storageSettings.values.deletePreset?.toString());
                    if (!id)
                        throw new Error('Select a preset first.');
                    const preset = await this.withWriteController((controller, guard) => controller.deletePreset(id, guard));
                    actionGuard();
                    if (this.getHomePresetId() === preset.id)
                        this.session.clearHomePreset();
                    return `#${preset.id} ${preset.name}`;
                });
                return false;

            case 'renamePresetButton':
                await this.runWriteAction('Rename camera preset', async () => {
                    const id = this.resolvePresetChoice(this.storageSettings.values.renamePreset?.toString());
                    if (!id)
                        throw new Error('Select a preset first.');
                    const name = this.storageSettings.values.renamePresetName?.toString() || '';
                    const preset = await this.withWriteController((controller, guard) => controller.renamePreset(id, name, guard));
                    return `#${preset.id} ${preset.name}`;
                });
                return false;

            case 'applyTour':
                await this.runWriteAction('Apply camera tour action', async () => {
                    const id = this.resolveTourId();
                    const action = this.getTourAction() as 'start' | 'stop' | 'pause';
                    await this.withWriteController((controller, guard) => controller.operateTour(id, action, guard));
                    return `tour ${id} ${action}`;
                });
                return false;

            case 'applyTourControl':
                // Stop/pause is a movement command, not a configuration write.
                // It deliberately does not require Allow Camera Writes and is
                // visible even when the profile/toggles disable tours or the
                // list could not be read. It reads its own Tour ID only, never
                // the write-gated Apply Tour selection.
                await this.runReadAction('Apply camera tour control', async () => {
                    const id = this.resolveTourControlId();
                    const action = this.storageSettings.values.tourControlAction?.toString() === 'pause' ? 'pause' : 'stop';
                    await this.session.withController((controller, guard) => controller.operateTour(id, action, guard));
                });
                return false;

            case 'saveTour':
                await this.runWriteAction('Save camera tour', async () => {
                    const id = Number(this.resolveTourChoice(this.storageSettings.values.tourSelection?.toString()));
                    if (!Number.isFinite(id) || id <= 0)
                        throw new Error('Select a tour first.');
                    const name = this.storageSettings.values.tourName?.toString() || '';
                    const optionalNumber = (value: unknown): number | undefined => {
                        if (value === undefined || value === null || value.toString().trim() === '')
                            return undefined;
                        const parsed = Number(value);
                        return Number.isFinite(parsed) ? parsed : undefined;
                    };
                    await this.withWriteController((controller, guard) => controller.modifyTour(
                        id,
                        name,
                        optionalNumber(this.storageSettings.values.tourRecurringTimes),
                        optionalNumber(this.storageSettings.values.tourRecurringDuration),
                        guard,
                    ));
                    return `tour ${id}`;
                });
                return false;

            case 'savePark':
                // Validate and build the payload inside withController(), after
                // the current connection has been ensured and detected. Cached
                // state from a previous camera must never authorize this write.
                await this.runWriteAction('Save camera park configuration', async actionGuard => {
                    const config = await this.withWriteController(async (controller, guard) => {
                        const config = this.session.parkConfigForSave(controller, {
                            enabled: this.storageSettings.values.parkEnabled === true,
                            parkTime: Number(this.storageSettings.values.parkTime),
                            actionMode: this.storageSettings.values.parkMode?.toString() || 'preset',
                            actionId: Number(this.storageSettings.values.parkActionId),
                        });
                        await controller.savePark(config, guard);
                        return config;
                    });
                    actionGuard();
                    this.session.clearParkDirty();
                    return `${config.actionMode} ${config.actionId}`;
                });
                return false;

            case 'quickPark':
                await this.runWriteAction('Park camera now', async () => {
                    await this.withWriteController((controller, guard) => controller.quickPark(guard));
                });
                return false;

            case 'calibrate':
                await this.runWriteAction('Calibrate camera PTZ', async () => {
                    await this.withWriteController((controller, guard) => controller.calibrate(guard));
                });
                return false;

            case 'profile':
            case 'enablePan':
            case 'enableTilt':
            case 'enableZoom':
            case 'enablePresets':
            case 'enableTours':
            case 'enablePark':
            case 'enableCalibration':
            case 'enableHome':
            case 'enableAbsolute':
            case 'enableRelative':
            case 'enableContinuous':
            case 'defaultSpeed':
            case 'continuousTimeoutMs':
            case 'stopGraceMs':
            case 'invertPan':
            case 'invertTilt':
            case 'homePreset':
                await this.storageSettings.putSetting(key, value);
                this.applySettingsToController();
                return false;

            case 'host':
            case 'username':
            case 'port':
            case 'channel':
                await this.storageSettings.putSetting(key, value);
                // A different host/port/username/channel is a different
                // connection. Drop the previous camera's cached names and
                // write history before any command can use them.
                this.lastWriteText = undefined;
                this.session.invalidateConnectionScope();
                this.session.scheduleClientReset(500);
                return false;

            case 'password':
                await this.storageSettings.putSetting(key, value);
                // Include a password-change epoch in the fingerprint so A→B→A
                // also invalidates the old cache.
                this.lastWriteText = undefined;
                this.session.bumpPasswordEpoch();
                this.session.scheduleClientReset(500);
                return false;

            case 'connectTimeoutMs':
            case 'readTimeoutMs':
            case 'writeTimeoutMs':
            case 'requestRetries':
            case 'retryDelayMs':
                await this.storageSettings.putSetting(key, value);
                this.session.scheduleClientReset(500);
                return false;

            case 'redetectOnFailure':
                await this.storageSettings.putSetting(key, value);
                if (value === false)
                    this.session.clearRedetectTimer();
                return false;

            default:
                throw new Error(`Unknown TP-Link PTZ setting: ${key}`);
        }
    }

    async release(): Promise<void> {
        await this.dispose();
        await super.release();
    }

    async dispose(): Promise<void> {
        this.destroyed = true;
        // A release must not wait for the full 20 s HTTP timeout when the
        // camera is offline. The session gives the stop a short best-effort
        // window, then closes the socket; the camera's continuous-move timeout
        // is the final safety net.
        await this.session.dispose();
    }

    private getDetectionStatusText(): string {
        switch (this.session.getState()) {
            case 'unconfigured':
                return `Not configured: ${this.session.getLastErrorText() || 'host or password missing'}`;
            case 'detecting':
                return 'Detecting camera capability…';
            case 'ready':
                return `Ready: ${this.getDetectedModel() || 'VIGI camera'}`;
            case 'unsupported':
                return `No PTZ: ${this.session.getLastErrorText() || 'camera reports no PTZ support'}`;
            case 'error':
                return `Detection failed: ${this.session.getLastErrorText() || 'unknown error'}`;
            default:
                if (this.session.isCachedUnsupported())
                    return 'Cached detection reports no PTZ.';
                if (!this.session.getCachedRawCapability())
                    return 'Not detected yet';
                return this.storageSettings.values.autoDetect === false
                    ? 'Cached detection; automatic detection is off.'
                    : 'Cached detection; refreshing…';
        }
    }

    private getDetectedModel(): string | undefined {
        return this.session.getDeviceInfo()?.model;
    }

    private getDetectedFirmware(): string | undefined {
        return this.session.getDeviceInfo()?.firmware;
    }

    private getCapabilitySummary(): string {
        const profile = this.getProfile();
        const capability = this.getCapability();
        if (profile === 'disabled')
            return this.getRawCapability() ? 'PTZ disabled by the feature set.' : 'No PTZ capability detected.';
        if (!capability.pan && !capability.tilt && !capability.zoom
            && !capability.presets && !capability.tours && !capability.park && !capability.calibrate)
            return this.getRawCapability() ? 'No enabled PTZ features for this feature set.' : 'No PTZ capability detected.';

        const features: string[] = [];
        if (capability.pan)
            features.push('pan');
        if (capability.tilt)
            features.push('tilt');
        if (capability.zoom)
            features.push('zoom');
        if (capability.absolute)
            features.push('absolute');
        if (capability.relative)
            features.push('relative');
        if (capability.continuous)
            features.push('continuous');
        if (capability.presets)
            features.push(`presets ${this.getPresetSource().length}/${capability.presetMax || '?'}`);
        if (capability.tours)
            features.push(`tours ${this.getTourSource().length}/${capability.tourMax || '?'}`);
        if (capability.park)
            features.push('park');
        if (capability.calibrate)
            features.push('calibration');
        if (capability.home)
            features.push('home');
        return features.join(', ') || 'No enabled features.';
    }

    private getLastDetectionText(): string {
        const lastDetectionAt = this.session.getLastDetectionAt();
        if (!lastDetectionAt)
            return 'Never';
        const date = new Date(lastDetectionAt);
        return Number.isNaN(date.getTime()) ? 'Unknown' : date.toISOString();
    }
}




function withTimeout<T>(promise: Promise<T>, milliseconds: number): Promise<T> {
    return new Promise<T>((resolve, reject) => {
        const timer = setTimeout(() => reject(new Error('Timed out reading the mixed camera settings.')), milliseconds);
        timer.unref?.();
        promise.then(value => {
            clearTimeout(timer);
            resolve(value);
        }, error => {
            clearTimeout(timer);
            reject(error);
        });
    });
}

export class TpLinkPtzMixinProvider extends ScryptedDeviceBase implements MixinProvider {
    async canMixin(type: ScryptedDeviceType, interfaces: string[]): Promise<string[] | undefined> {
        if (type !== ScryptedDeviceType.Doorbell && type !== ScryptedDeviceType.Camera)
            return;
        if (!interfaces.includes(ScryptedInterface.VideoCamera) || !interfaces.includes(ScryptedInterface.Settings))
            return;

        return [
            ScryptedInterface.PanTiltZoom,
            ScryptedInterface.Settings,
        ];
    }

    async getMixin(mixinDevice: VideoCamera & Settings, mixinDeviceInterfaces: ScryptedInterface[], mixinDeviceState: WritableDeviceState): Promise<any> {
        return new TpLinkPtzMixin({
            mixinProviderNativeId: this.nativeId,
            group: 'TP-Link PTZ',
            groupKey: 'tplink-ptz',
            mixinDevice,
            mixinDeviceInterfaces,
            mixinDeviceState,
        });
    }

    async releaseMixin(_id: string, mixinDevice: any): Promise<void> {
        await (mixinDevice as TpLinkPtzMixin).dispose();
    }
}

export class TpLinkPtzPlugin extends ScryptedDeviceBase implements DeviceProvider {
    constructor(nativeId?: string) {
        super(nativeId);

        process.nextTick(() => {
            sdk.deviceManager.onDeviceDiscovered({
                nativeId: 'ptz',
                type: ScryptedDeviceType.Builtin,
                interfaces: [
                    ScryptedInterface.MixinProvider,
                ],
                name: 'TP-Link PTZ',
            });
        });
    }

    async getDevice(nativeId: string): Promise<any> {
        if (nativeId === 'ptz')
            return new TpLinkPtzMixinProvider('ptz');
    }

    async releaseDevice(_id: string, _nativeId: string): Promise<void> {
    }
}

export default TpLinkPtzPlugin;
