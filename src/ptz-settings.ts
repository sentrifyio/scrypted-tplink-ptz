import { PtzProfile } from './ptz-controller';

export const profileLabels: Record<PtzProfile, string> = {
    auto: 'Auto (detect)',
    c540w: 'C540-W',
    'pan-tilt': 'Pan/Tilt only',
    disabled: 'Disabled',
    custom: 'Custom',
};

export const profileChoices = [
    profileLabels.auto,
    profileLabels.c540w,
    profileLabels['pan-tilt'],
    profileLabels.disabled,
    profileLabels.custom,
];

export function profileFromLabel(value: unknown): PtzProfile {
    const label = value?.toString();
    for (const [profile, candidate] of Object.entries(profileLabels)) {
        if (candidate === label)
            return profile as PtzProfile;
    }
    return 'auto';
}

// Every key in this set changes a setting stored on the camera. PTZ movement
// is not in this set: it is a command, not a configuration write.
export const cameraWriteKeys = new Set([
    'savePreset',
    'deletePresetButton',
    'renamePresetButton',
    'applyTour',
    'saveTour',
    'savePark',
    'quickPark',
    'calibrate',
]);

export function isCameraWriteKey(key: string): boolean {
    return cameraWriteKeys.has(key);
}

export const cameraWriteGateMessage =
    'Enable "Allow Camera Writes" before using camera write actions. '
    + 'Those actions change settings stored on the camera.';

export const cameraWriteNotReadyMessage =
    'Camera writes are unavailable until detection verifies the current camera connection. '
    + 'Wait for detection to finish or press Retry Detection and try again.';


// Settings that are stored only in plugin storage. They never write to the
// camera when changed; the camera-write buttons do that explicitly.
export const storageOnlySettings = new Set([
    'allowCameraWrites',
    'autoDetect',
    'verboseLogging',
    'redetectDelayMs',
    'presetName',
    'presetId',
    'deletePreset',
    'renamePreset',
    'renamePresetName',
    'tourSelection',
    'tourAction',
    'tourId',
    'tourControlAction',
    'tourName',
    'tourRecurringTimes',
    'tourRecurringDuration',
    'parkEnabled',
    'parkTime',
    'parkMode',
    'parkActionId',
]);

export function isStorageOnlySetting(key: string): boolean {
    return storageOnlySettings.has(key);
}

export const parkDirtyKeys = new Set([
    'parkEnabled',
    'parkTime',
    'parkMode',
    'parkActionId',
]);

export type ParkDirtyField = 'enabled' | 'parkTime' | 'actionMode' | 'actionId';

export const parkDirtyFieldByKey: Record<string, ParkDirtyField> = {
    parkEnabled: 'enabled',
    parkTime: 'parkTime',
    parkMode: 'actionMode',
    parkActionId: 'actionId',
};
