import assert from 'node:assert/strict';
import test from 'node:test';
import fixture from './fixtures/c540w.json';
import { PtzConsole, PtzController, VigiPtzApi } from '../src/ptz-controller';
import { VigiError } from '../src/vigi-error';
import { VigiParkConfig, parsePresets, parseTours } from '../src/vigi-types';

class FakeConsole implements PtzConsole {
    messages: string[] = [];
    log(...args: any[]) { this.messages.push(args.join(' ')); }
    warn(...args: any[]) { this.messages.push(args.join(' ')); }
    error(...args: any[]) { this.messages.push(args.join(' ')); }
}

class FakeApi implements VigiPtzApi {
    config: any = {
        capability: JSON.parse(JSON.stringify(fixture.capability)),
        basic_config: JSON.parse(JSON.stringify(fixture.basic_config)),
        park_config: JSON.parse(JSON.stringify(fixture.park_config)),
    };
    presets = parsePresets(fixture.presets);
    tours = parseTours(fixture.tours);
    status: any = fixture.status;
    deviceInfo: any = fixture.device_info;
    calls: { name: string; args: any }[] = [];
    warnings: string[] = [];
    configCalls = 0;

    failConfig?: unknown;
    failPresets?: unknown;
    failTours?: unknown;
    failParkConfig?: unknown;
    failStatus?: unknown;
    failDeviceInfo?: unknown;
    failMove?: unknown;
    omitParkConfig = false;
    calibrateGate?: Promise<void>;
    quickParkGate?: Promise<void>;
    tourGate?: Promise<void>;

    private record(name: string, args?: any) {
        this.calls.push({ name, args });
        if (this.failMove)
            throw this.failMove;
    }

    async getPtzConfig() {
        this.configCalls++;
        if (this.failConfig)
            throw this.failConfig;
        if (this.omitParkConfig) {
            const rest = { ...this.config };
            delete rest.park_config;
            return rest;
        }
        return this.config;
    }
    async getParkConfig() {
        if (this.failParkConfig)
            throw this.failParkConfig;
        return this.config.park_config;
    }
    async getPresets() {
        if (this.failPresets)
            throw this.failPresets;
        return this.presets.map(preset => ({ ...preset }));
    }
    async getTours() {
        if (this.failTours)
            throw this.failTours;
        return {
            tour_config: {},
            tour: this.tours.map(tour => ({
                [`tour_${tour.id}`]: {
                    index: String(tour.id - 1),
                    name: encodeURIComponent(tour.name),
                    status: tour.status || 'idle',
                    recurring_times: tour.recurringTimes,
                    recurring_duration: tour.recurringDuration,
                },
            })),
        };
    }
    async getPtzStatus() {
        if (this.failStatus)
            throw this.failStatus;
        return this.status;
    }
    async getDeviceInfo() {
        if (this.failDeviceInfo)
            throw this.failDeviceInfo;
        return this.deviceInfo;
    }
    async absoluteMove(move: any) { this.record('absoluteMove', move); }
    async relativeMove(move: any) { this.record('relativeMove', move); }
    async continuousMove(move: any) { this.record('continuousMove', move); }
    async stop() { this.record('stop'); }
    async gotoHome(move: any) { this.record('gotoHome', move); }
    async gotoPreset(id: string) { this.record('gotoPreset', id); }
    async setPreset(id: number, name: string, savePtz: boolean) {
        this.record('setPreset', { id, name, savePtz });
        const existing = this.presets.find(preset => preset.id === String(id));
        if (existing)
            existing.name = name;
        else
            this.presets.push({ id: String(id), name, readOnly: false });
    }
    async removePreset(id: string) {
        this.record('removePreset', id);
        this.presets = this.presets.filter(preset => preset.id !== String(id));
    }
    async operateTour(id: number, action: 'start' | 'stop' | 'pause') {
        this.record('operateTour', { id, action });
        if (action === 'start' && this.tourGate)
            await this.tourGate;
    }
    async modifyTour(id: number, name: string, recurringTimes?: number, recurringDuration?: number) {
        this.record('modifyTour', { id, name, recurringTimes, recurringDuration });
        const tour = this.tours.find(entry => entry.id === id);
        if (tour) {
            tour.name = name;
            if (recurringTimes !== undefined)
                tour.recurringTimes = recurringTimes;
            if (recurringDuration !== undefined)
                tour.recurringDuration = recurringDuration;
        }
    }
    async setParkConfig(config: VigiParkConfig) { this.record('setParkConfig', config); }
    async quickPark() {
        this.record('quickPark');
        if (this.quickParkGate)
            await this.quickParkGate;
    }
    async calibrate() {
        this.record('calibrate');
        if (this.calibrateGate)
            await this.calibrateGate;
    }
}

function create(options: Partial<ConstructorParameters<typeof PtzController>[0]> = {}) {
    const api = new FakeApi();
    const console = new FakeConsole();
    const controller = new PtzController({
        api,
        console,
        ...options,
    });
    return { api, console, controller };
}

async function waitFor(predicate: () => boolean, timeoutMs = 1000): Promise<void> {
    const start = Date.now();
    while (!predicate()) {
        if (Date.now() - start > timeoutMs)
            throw new Error('Timed out waiting for condition.');
        await new Promise(resolve => setTimeout(resolve, 5));
    }
}

function deferred() {
    let resolve!: () => void;
    const promise = new Promise<void>(res => {
        resolve = res;
    });
    return { promise, resolve };
}

test('C540-W detection reports pan/tilt, presets, tours and park', async () => {
    const { api, controller } = create();
    const result = await controller.detect();
    assert.equal(result.state, 'ready');
    assert.equal(controller.getState(), 'ready');
    assert.equal(controller.getCapability().pan, true);
    assert.equal(controller.getCapability().tilt, true);
    assert.equal(controller.getCapability().zoom, false);
    assert.equal(controller.getPresets().length, 5);
    assert.equal(controller.getTours().length, 1);
    assert.equal(controller.getParkConfig()?.actionMode, 'tour');
    assert.equal(controller.getDeviceInfo()?.model, 'VIGI C540-W');
    assert.equal(controller.getStatus()?.statusPan, 'idle');
    assert.equal(api.calls.length, 0);
    const caps = controller.getScryptedCapabilities();
    assert.equal(caps.pan, true);
    assert.equal(caps.tilt, true);
    assert.equal(caps.zoom, false);
    assert.equal(caps.presets['1'], 'Alpha Point');
});

test('C340-W-style -40106 becomes unsupported without throwing', async () => {
    const { api, controller } = create();
    api.failConfig = new VigiError('The camera reports that PTZ is not supported.', 'camera', { code: -40106 });
    const result = await controller.detect();
    assert.equal(result.state, 'unsupported');
    assert.equal(controller.getState(), 'unsupported');
    assert.equal(controller.getCapability().pan, false);
    assert.match(controller.getLastError() || '', /PTZ is not supported/);
});

test('a camera that becomes unsupported clears cached presets, tours and park', async () => {
    const { api, controller } = create();
    await controller.detect();
    assert.equal(controller.getPresets().length, 5);
    assert.equal(controller.getTours().length, 1);
    assert.equal(controller.getParkConfig()?.actionMode, 'tour');

    api.failConfig = new VigiError('PTZ is not supported.', 'camera', { code: -40106 });
    const result = await controller.detect();
    assert.equal(result.state, 'unsupported');
    assert.equal(controller.getPresets().length, 0);
    assert.equal(controller.getTours().length, 0);
    assert.equal(controller.getParkConfig(), undefined);
    assert.equal(controller.isParkConfigLoaded(), false);
});

test('a non-VIGI JSON/protocol failure is an error state, not a crash', async () => {
    const { api, controller } = create();
    api.failConfig = new VigiError('The camera returned a non-JSON response.', 'protocol');
    const result = await controller.detect();
    assert.equal(result.state, 'error');
    assert.equal(controller.getState(), 'error');
    assert.equal(controller.getCapability().pan, false);
});

test('a transport failure is an error state, not a crash', async () => {
    const { api, controller } = create();
    api.failConfig = new VigiError('Unable to reach 127.0.0.1:443.', 'transport');
    const result = await controller.detect();
    assert.equal(result.state, 'error');
    assert.equal(controller.getState(), 'error');
});

test('a failed refresh keeps the last known good capability', async () => {
    const { api, controller } = create();
    await controller.detect();
    assert.equal(controller.getPresets().length, 5);

    api.failConfig = new VigiError('Camera went offline.', 'transport');
    const result = await controller.detect();
    assert.equal(result.state, 'error');
    assert.equal(controller.getState(), 'error');
    assert.equal(controller.getCapability().pan, true);
    assert.equal(controller.getPresets().length, 5);
});

test('absolute movement maps positions and speeds', async () => {
    const { api, controller } = create();
    await controller.detect();
    await controller.command({
        movement: 'Absolute',
        pan: 0.25,
        tilt: -0.5,
        speed: { pan: 0.75, tilt: 0.25 },
    });
    const call = api.calls.find(entry => entry.name === 'absoluteMove');
    assert.deepEqual(call?.args, {
        pan: 0.25,
        tilt: -0.5,
        zoom: 0,
        speedPan: 0.75,
        speedTilt: 0.25,
        // The C540-W has no zoom axis; a nonexistent axis must not receive
        // the configured default speed.
        speedZoom: 0,
    });
});

test('inverted axes apply to relative and continuous movement', async () => {
    const { api, controller } = create({ invertPan: true, invertTilt: true });
    await controller.detect();
    await controller.command({ movement: 'Relative', pan: 0.1, tilt: 0.2 });
    const relative = api.calls.find(entry => entry.name === 'relativeMove');
    assert.equal(relative?.args.pan, -0.1);
    assert.equal(relative?.args.tilt, -0.2);

    await controller.command({ movement: 'Continuous', pan: 0.5, tilt: -0.5 });
    const continuous = api.calls.find(entry => entry.name === 'continuousMove');
    assert.equal(continuous?.args.pan, -0.5);
    assert.equal(continuous?.args.tilt, 0.5);
});

test('relative and continuous zero movement becomes stop', async () => {
    const { api, controller } = create();
    await controller.detect();
    await controller.command({ movement: 'Relative', pan: 0, tilt: 0 });
    await controller.command({ movement: 'Continuous', pan: 0, tilt: 0 });
    assert.equal(api.calls.filter(entry => entry.name === 'stop').length, 2);
});

test('continuous movement applies speed and timeout', async () => {
    const { api, controller } = create();
    await controller.detect();
    await controller.command({
        movement: 'Continuous',
        pan: 0.5,
        tilt: -0.5,
        speed: { pan: 0.5 },
        timeout: 1500,
    });
    const call = api.calls.find(entry => entry.name === 'continuousMove');
    assert.deepEqual(call?.args, { pan: 0.25, tilt: -0.5, zoom: 0, timeout: 1500 });
});

test('continuous movement has a local stop watchdog', async () => {
    const { api, controller } = create({ continuousTimeoutMs: 100, stopGraceMs: 0 });
    await controller.detect();
    await controller.command({ movement: 'Continuous', pan: 0.5, tilt: 0 });
    await new Promise(resolve => setTimeout(resolve, 250));
    assert.equal(api.calls.some(entry => entry.name === 'stop'), true);
});

test('the continuous watchdog stops while acknowledgement is pending and is not rearmed by a late reply', async t => {
    const { api, controller } = create({ stopGraceMs: 0 });
    t.after(() => controller.dispose());
    await controller.detect();
    const acknowledgement = deferred();
    const stopped = deferred();
    t.after(acknowledgement.resolve);
    api.continuousMove = async () => { await acknowledgement.promise; };
    api.stop = async () => {
        api.calls.push({ name: 'stop', args: undefined });
        stopped.resolve();
    };
    let acknowledged = false;
    const movement = controller.command({ movement: 'Continuous', pan: 0.5, timeout: 100 })
        .then(() => { acknowledged = true; });
    t.after(async () => {
        acknowledgement.resolve();
        await movement.catch(() => {});
    });
    const timeout = setTimeout(stopped.resolve, 500);
    t.after(() => clearTimeout(timeout));
    await stopped.promise;
    assert.equal(acknowledged, false);
    assert.equal(api.calls.filter(call => call.name === 'stop').length, 1,
        'the watchdog must not wait for the movement acknowledgement');
    acknowledgement.resolve();
    await movement;
    await new Promise(resolve => setTimeout(resolve, 150));
    assert.equal(api.calls.filter(call => call.name === 'stop').length, 1,
        'a late reply must not establish a second stop deadline');
});

test('preset movement accepts id and decoded camera name', async () => {
    const { api, controller } = create();
    await controller.detect();
    await controller.command({ movement: 'Preset', preset: '3' });
    await controller.command({ movement: 'Preset', preset: 'Charlie Point' });
    const calls = api.calls.filter(entry => entry.name === 'gotoPreset');
    assert.deepEqual(calls.map(call => call.args), ['3', '3']);
});

test('unknown preset is rejected', async () => {
    const { controller } = create();
    await controller.detect();
    await assert.rejects(
        controller.command({ movement: 'Preset', preset: 'does not exist' }),
        /not in the current camera preset list|not found/,
    );
});

test('home uses a configured preset when the camera has no native home', async () => {
    const { api, console, controller } = create({ homePreset: '3' });
    await controller.detect();
    await controller.command({ movement: 'Home' });
    assert.equal(api.calls.find(entry => entry.name === 'gotoPreset')?.args, '3');

    controller.setOptions({ homePreset: '' });
    const before = api.calls.length;
    await controller.command({ movement: 'Home' });
    assert.equal(api.calls.length, before);

    const noHome = create();
    await noHome.controller.detect();
    await noHome.controller.command({ movement: 'Home' });
    assert.equal(noHome.api.calls.some(entry => entry.name === 'gotoPreset'), false);
    assert.equal(noHome.console.messages.some(message => /no home position/.test(message)), true);
    assert.equal(console.messages.length >= 0, true);
});

test('native home is used when the camera advertises it', async () => {
    const { api, controller } = create();
    api.config.capability.home_position_mode = 'on';
    await controller.detect();
    await controller.command({ movement: 'Home' });
    assert.equal(api.calls.some(entry => entry.name === 'gotoHome'), true);
});

test('disabled and pan-tilt profiles reject unavailable commands', async () => {
    const disabled = create({ profile: 'disabled' });
    await disabled.controller.detect();
    await assert.rejects(
        disabled.controller.command({ movement: 'Relative', pan: 0.1, tilt: 0 }),
        /disabled/,
    );

    const panTilt = create({ profile: 'pan-tilt' });
    await panTilt.controller.detect();
    await assert.rejects(
        panTilt.controller.command({ movement: 'Preset', preset: '3' }),
        /Presets are disabled/,
    );
});

test('save preset chooses the next free id and refreshes names', async () => {
    const { api, controller } = create();
    await controller.detect();
    const saved = await controller.savePreset('New view');
    assert.equal(saved.id, 6);
    assert.equal(controller.getPresets().length, 6);
    assert.equal(controller.getPresets().find(preset => preset.id === '6')?.name, 'New view');
    const call = api.calls.find(entry => entry.name === 'setPreset');
    assert.deepEqual(call?.args, { id: 6, name: 'New view', savePtz: true });
});

test('save preset can use an explicit id and rejects empty names', async () => {
    const { controller } = create();
    await controller.detect();
    const saved = await controller.savePreset('Explicit', 10);
    assert.equal(saved.id, 10);
    await assert.rejects(controller.savePreset('   '), /name is required/);
    await assert.rejects(controller.savePreset('Bad id', 500), /between 1 and 300/);
});

test('delete and rename preset update the camera and local list', async () => {
    const { api, controller } = create();
    await controller.detect();
    const deleted = await controller.deletePreset('3');
    assert.equal(deleted.name, 'Charlie Point');
    assert.equal(controller.getPresets().some(preset => preset.id === '3'), false);

    const renamed = await controller.renamePreset('2', 'Side yard');
    assert.equal(renamed.name, 'Side yard');
    assert.equal(controller.getPresets().find(preset => preset.id === '2')?.name, 'Side yard');
    assert.equal(api.calls.filter(entry => entry.name === 'setPreset').some(entry => entry.args.savePtz === false), true);
});

test('tour actions and basic edits are forwarded', async () => {
    const { api, controller } = create();
    await controller.detect();
    await controller.operateTour(1, 'start');
    assert.deepEqual(api.calls.find(entry => entry.name === 'operateTour')?.args, { id: 1, action: 'start' });
    await controller.modifyTour(1, 'Night patrol', 3, 60000);
    assert.equal(controller.getTours()[0].name, 'Night patrol');
    assert.equal(controller.getTours()[0].recurringTimes, 3);
});

test('park save validates range and quick park is forwarded', async () => {
    const { api, controller } = create();
    await controller.detect();
    await controller.savePark({
        enabled: true,
        parkTime: 30,
        actionMode: 'preset',
        actionId: 1,
        type: 'id',
    });
    assert.equal(api.calls.some(entry => entry.name === 'setParkConfig'), true);
    await assert.rejects(
        controller.savePark({ enabled: true, parkTime: 1, actionMode: 'preset', actionId: 1, type: 'id' }),
        /between 5 and 720/,
    );
    await controller.quickPark();
    assert.equal(api.calls.some(entry => entry.name === 'quickPark'), true);
});

test('calibration and status refresh are forwarded', async () => {
    const { api, controller } = create();
    await controller.detect();
    await controller.calibrate();
    assert.equal(api.calls.some(entry => entry.name === 'calibrate'), true);
    const status = await controller.refreshStatus();
    assert.equal(status.statusTilt, 'idle');
});

test('command before detection waits for detection', async () => {
    const { api, controller } = create();
    await controller.command({ movement: 'Relative', pan: 0.1, tilt: 0 });
    assert.equal(api.calls.some(entry => entry.name === 'relativeMove'), true);
    assert.equal(controller.getState(), 'ready');
});

test('a preset refresh failure after save keeps the local preset visible', async () => {
    const { api, controller } = create();
    await controller.detect();
    api.failPresets = new VigiError('preset refresh failed', 'transport');
    const saved = await controller.savePreset('Local only');
    assert.equal(saved.id, 6);
    assert.equal(controller.getPresets().find(preset => preset.id === '6')?.name, 'Local only');
    assert.equal(controller.getOptionalErrors().some(error => error.startsWith('preset refresh after save:')), true);
});

test('an optional preset read failure during detection preserves previous names', async () => {
    const { api, controller } = create();
    await controller.detect();
    api.failPresets = new VigiError('preset read failed', 'transport');
    const result = await controller.detect();
    assert.equal(result.state, 'ready');
    assert.equal(controller.getPresets().length, 5);
    assert.equal(controller.getOptionalErrors().some(error => error.startsWith('presets:')), true);
});


test('an authentication failure during the optional model read does not consume a second login', async () => {
    const { api, controller } = create();
    api.failDeviceInfo = new VigiError('VIGI login failed', 'auth', { code: -40401 });
    const result = await controller.detect();
    assert.equal(result.state, 'error');
    assert.equal(api.configCalls, 0);
    assert.equal(controller.getState(), 'error');
});

test('auto-id preset save refuses an unknown preset list instead of overwriting preset 1', async () => {
    const { api, controller } = create();
    api.failPresets = new VigiError('preset read timed out', 'transport');
    const result = await controller.detect();
    assert.equal(result.state, 'ready');
    assert.equal(controller.isPresetListKnown(), false);
    assert.equal(controller.getPresets().length, 0);

    await assert.rejects(controller.savePreset('New view'), /preset list is unavailable/);
    assert.equal(api.calls.some(entry => entry.name === 'setPreset'), false);

    // An explicit id is the user's deliberate overwrite choice.
    const saved = await controller.savePreset('Explicit', 9);
    assert.equal(saved.id, 9);
    assert.equal(api.calls.find(entry => entry.name === 'setPreset')?.args.id, 9);
});

test('park validation uses the detected modes and id ranges', async () => {
    const { api, controller } = create();
    await controller.detect();
    await controller.savePark({
        enabled: true,
        parkTime: 600,
        actionMode: 'tour',
        actionId: 1,
        type: 'id',
    });
    const saved = api.calls.find(entry => entry.name === 'setParkConfig')?.args;
    assert.equal(saved.parkTime, 600);
    assert.equal(saved.actionMode, 'tour');
    assert.equal(saved.actionId, 1);

    await assert.rejects(
        controller.savePark({ enabled: true, parkTime: 30, actionMode: 'scan', actionId: 1, type: 'id' }),
        /must be one of/,
    );
    await assert.rejects(
        controller.savePark({ enabled: true, parkTime: 30, actionMode: 'tour', actionId: 9, type: 'id' }),
        /tour id must be between 1 and 8/,
    );
    await assert.rejects(
        controller.savePark({ enabled: true, parkTime: 30, actionMode: 'preset', actionId: 301, type: 'id' }),
        /preset id must be between 1 and 300/,
    );
});

test('a later absolute move clears the previous continuous stop watchdog', async () => {
    const { api, controller } = create({ continuousTimeoutMs: 100, stopGraceMs: 0 });
    await controller.detect();
    await controller.command({ movement: 'Continuous', pan: 0.5, tilt: 0, timeout: 100 });
    await controller.command({ movement: 'Absolute', pan: 0.1, tilt: 0.1 });
    await new Promise(resolve => setTimeout(resolve, 250));
    assert.equal(api.calls.some(entry => entry.name === 'stop'), false);
    assert.equal(api.calls.some(entry => entry.name === 'absoluteMove'), true);
});

test('forceStop sends a stop without waiting for the command queue', async () => {
    const { api, controller } = create();
    await controller.detect();
    await controller.forceStop();
    assert.equal(api.calls.some(entry => entry.name === 'stop'), true);
});

test('a -40101 during the mandatory capability read is unsupported', async () => {
    const { api, controller } = create();
    api.failConfig = new VigiError('This command is not supported.', 'camera', { code: -40101 });
    const result = await controller.detect();
    assert.equal(result.state, 'unsupported');
    assert.equal(controller.getState(), 'unsupported');
    assert.equal(controller.getCapability().pan, false);
});

test('a -40101 command error stays a non-fatal error after successful detection', async () => {
    const { api, controller } = create();
    await controller.detect();
    assert.equal(controller.getState(), 'ready');
    api.failMove = new VigiError('This command is not supported.', 'camera', { code: -40101 });
    await assert.rejects(
        controller.command({ movement: 'Relative', pan: 0.1, tilt: 0 }),
        /-40101|not support/,
    );
    assert.equal(controller.getState(), 'ready');
    assert.equal(controller.getCapability().pan, true);
    assert.equal(api.calls.some(entry => entry.name === 'relativeMove'), true);
});

test('absolute zoom omitted uses the current camera zoom instead of zero', async () => {
    const { api, controller } = create();
    api.config.capability.position_zoom_range = ['-1.000000', '1.000000'];
    api.status = { ...api.status, position_zoom: '0.400000' };
    await controller.detect();
    await controller.command({ movement: 'Absolute', pan: 0.2, tilt: 0.3 });
    const absolute = api.calls.find(entry => entry.name === 'absoluteMove')?.args;
    assert.equal(absolute.zoom, 0.4);
});

test('custom profile rejects movement on disabled axes', async () => {
    const { api, controller } = create({ profile: 'custom', toggles: { pan: false } });
    await controller.detect();
    await assert.rejects(
        controller.command({ movement: 'Relative', pan: 0.5, tilt: 0 }),
        /pan is disabled/,
    );
    await assert.rejects(
        controller.command({ movement: 'Continuous', zoom: 0.5 }),
        /zoom is disabled/,
    );

    await controller.command({ movement: 'Relative', pan: 0, tilt: 0.5 });
    const relative = api.calls.find(entry => entry.name === 'relativeMove')?.args;
    assert.equal(relative.pan, 0);
    assert.equal(relative.tilt, 0.5);
});

test('absolute movement with a disabled pan keeps the current pan position', async () => {
    const { api, controller } = create({ profile: 'custom', toggles: { pan: false } });
    await controller.detect();
    await controller.command({ movement: 'Absolute', tilt: 0.2 });
    const absolute = api.calls.find(entry => entry.name === 'absoluteMove')?.args;
    assert.equal(absolute.pan, Number(fixture.status.position_pan));
    assert.equal(absolute.tilt, 0.2);
});

test('non-finite command values are rejected before reaching the camera', async () => {
    const { api, controller } = create();
    await controller.detect();
    await assert.rejects(
        controller.command({ movement: 'Relative', pan: Number.NaN, tilt: 0 }),
        /finite number/,
    );
    assert.equal(api.calls.some(entry => entry.name === 'relativeMove'), false);
});

test('a deleted home preset is rejected instead of sending a stale preset id', async () => {
    const { controller } = create({ homePreset: '3' });
    await controller.detect();
    await controller.command({ movement: 'Home' });
    await controller.deletePreset('3');
    await assert.rejects(controller.command({ movement: 'Home' }), /home preset no longer exists/);
});

test('read-only presets cannot be deleted or renamed', async () => {
    const { api, controller } = create();
    const readOnly = api.presets.find(preset => preset.id === '4');
    assert.ok(readOnly);
    readOnly.readOnly = true;
    await controller.detect();
    await assert.rejects(controller.deletePreset('4'), /read-only/);
    await assert.rejects(controller.renamePreset('4', 'Nope'), /read-only/);
});

test('tour recurring times are validated against the camera range', async () => {
    const { controller } = create();
    await controller.detect();
    await assert.rejects(controller.modifyTour(1, 'Bad', 0), /between 1 and 100/);
    await assert.rejects(controller.modifyTour(1, 'Bad', 101), /between 1 and 100/);
});

test('tour recurring duration rejects unit-independent invalid values', async () => {
    const { api, controller } = create();
    await controller.detect();
    await assert.rejects(controller.modifyTour(1, 'Bad', 1, 0), /positive integer/);
    await assert.rejects(controller.modifyTour(1, 'Bad', 1, -1), /positive integer/);
    await assert.rejects(controller.modifyTour(1, 'Bad', 1, 1.5), /positive integer/);
    await assert.rejects(controller.modifyTour(1, 'Bad', 1, 24 * 60 * 60 * 1000 + 1), /positive integer/);
    await controller.modifyTour(1, 'Good', 1, 36000);
    assert.equal(api.calls.some(entry => entry.name === 'modifyTour'), true);
});

test('an invalid command does not cancel the continuous-move watchdog', async () => {
    const { api, controller } = create({ continuousTimeoutMs: 100, stopGraceMs: 0 });
    await controller.detect();
    await controller.command({ movement: 'Continuous', pan: 0.5, tilt: 0, timeout: 100 });

    await assert.rejects(
        controller.command({ movement: 'Relative', pan: Number.NaN, tilt: 0 }),
        /finite number/,
    );
    await new Promise(resolve => setTimeout(resolve, 250));
    assert.equal(api.calls.some(entry => entry.name === 'stop'), true);
});

test('Preset and native Home reject a disabled pan axis', async () => {
    const preset = create({ profile: 'custom', toggles: { pan: false } });
    await preset.controller.detect();
    await assert.rejects(
        preset.controller.command({ movement: 'Preset', preset: '3' }),
        /pan is disabled/,
    );
    assert.equal(preset.api.calls.some(entry => entry.name === 'gotoPreset'), false);

    const home = create({ profile: 'custom', toggles: { pan: false } });
    home.api.config.capability.home_position_mode = 'on';
    await home.controller.detect();
    await assert.rejects(
        home.controller.command({ movement: 'Home' }),
        /pan is disabled/,
    );
    assert.equal(home.api.calls.some(entry => entry.name === 'gotoHome'), false);
});

test('the home-preset fallback rejects a disabled pan axis', async () => {
    const { api, controller } = create({ profile: 'custom', toggles: { pan: false }, homePreset: '3' });
    await controller.detect();
    await assert.rejects(
        controller.command({ movement: 'Home' }),
        /pan is disabled/,
    );
    assert.equal(api.calls.some(entry => entry.name === 'gotoPreset'), false);
});

test('tours, park and calibration reject a disabled pan axis', async () => {
    const { api, controller } = create({ profile: 'custom', toggles: { pan: false } });
    await controller.detect();
    await assert.rejects(controller.operateTour(1, 'start'), /pan is disabled/);
    await assert.rejects(controller.quickPark(), /pan is disabled/);
    await assert.rejects(controller.calibrate(), /pan is disabled/);
    assert.equal(api.calls.some(entry => entry.name === 'operateTour'), false);
    assert.equal(api.calls.some(entry => entry.name === 'quickPark'), false);
    assert.equal(api.calls.some(entry => entry.name === 'calibrate'), false);

    // Stopping a tour is still allowed so a running patrol can be stopped.
    await controller.operateTour(1, 'stop');
    assert.equal(api.calls.some(entry => entry.name === 'operateTour'), true);
});

test('park config is read separately when the combined PTZ read omits it', async () => {
    const { api, controller } = create();
    api.omitParkConfig = true;
    const result = await controller.detect();
    assert.equal(result.state, 'ready');
    assert.equal(controller.isParkConfigLoaded(), true);
    assert.equal(controller.getParkConfig()?.actionMode, 'tour');
});

test('a failed separate park-config read is recorded and stays unknown', async () => {
    const { api, controller } = create();
    api.omitParkConfig = true;
    api.failParkConfig = new VigiError('park config read failed', 'transport');
    const result = await controller.detect();
    assert.equal(result.state, 'ready');
    assert.equal(controller.isParkConfigLoaded(), false);
    assert.equal(controller.getParkConfig(), undefined);
    assert.equal(controller.getOptionalErrors().some(entry => entry.startsWith('park:')), true);
});

test('gotoPreset rejects an id that is not in the current preset list', async () => {
    const { api, controller } = create();
    await controller.detect();
    await assert.rejects(
        controller.command({ movement: 'Preset', preset: '99' }),
        /not in the current camera preset list/,
    );
    assert.equal(api.calls.some(entry => entry.name === 'gotoPreset'), false);
});

test('gotoPreset refuses an unknown preset list instead of sending a numeric id', async () => {
    const { api, controller } = create();
    api.failPresets = new VigiError('preset read failed', 'transport');
    const result = await controller.detect();
    assert.equal(result.state, 'ready');
    await assert.rejects(
        controller.command({ movement: 'Preset', preset: '1' }),
        /preset list is unavailable/,
    );
    assert.equal(api.calls.some(entry => entry.name === 'gotoPreset'), false);
});

test('tour actions refuse an unknown tour list instead of sending a numeric id', async () => {
    const { api, controller } = create();
    api.failTours = new VigiError('tour read failed', 'transport');
    const result = await controller.detect();
    assert.equal(result.state, 'ready');
    await assert.rejects(controller.operateTour(1, 'start'), /tour list is unavailable/);
    assert.equal(api.calls.some(entry => entry.name === 'operateTour'), false);
});

test('tour actions and edits require membership in the current tour list', async () => {
    const { api, controller } = create();
    await controller.detect();
    await assert.rejects(controller.operateTour(2, 'start'), /not in the current camera tour list/);
    await assert.rejects(controller.modifyTour(2, 'Missing'), /not in the current camera tour list/);
    assert.equal(api.calls.some(entry => entry.name === 'operateTour'), false);
    assert.equal(api.calls.some(entry => entry.name === 'modifyTour'), false);
});

test('park action ids require membership in the current preset/tour lists', async () => {
    const { api, controller } = create();
    await controller.detect();
    const base = { enabled: true, parkTime: 30, type: 'id' };
    await assert.rejects(
        controller.savePark({ ...base, actionMode: 'preset', actionId: 7 }),
        /not in the current camera preset list/,
    );
    await assert.rejects(
        controller.savePark({ ...base, actionMode: 'tour', actionId: 2 }),
        /not in the current camera tour list/,
    );
    assert.equal(api.calls.some(entry => entry.name === 'setParkConfig'), false);
});

test('native Home maps speeds to the schema 1…64 range and omits absent axes', async () => {
    const { api, controller } = create({ defaultSpeed: 0.5 });
    api.config.capability.home_position_mode = 'on';
    api.config.capability.speed_pan_max = '0.800000';
    await controller.detect();
    await controller.command({ movement: 'Home' });
    const call = api.calls.find(entry => entry.name === 'gotoHome');
    // 0.5 normalized maps to round(1 + 0.5*63) = 33, independent of the
    // camera's normalized speed maximum.
    assert.equal(call?.args.speedPan, 33);
    assert.equal(call?.args.speedTilt, 33);
    assert.equal(call?.args.speedZoom, undefined);
});

test('a successful refresh that omits the saved preset still merges it locally', async () => {
    const { api, controller } = create();
    await controller.detect();
    const original = api.getPresets.bind(api);
    api.getPresets = async () => (await original()).filter(preset => preset.id !== '6');
    const saved = await controller.savePreset('New view');
    assert.equal(saved.id, 6);
    assert.equal(controller.getPresets().some(preset => preset.id === '6' && preset.name === 'New view'), true);
});

test('an explicit preset save cannot overwrite a read-only preset', async () => {
    const { api, controller } = create();
    api.presets.find(preset => preset.id === '4')!.readOnly = true;
    await controller.detect();
    await assert.rejects(controller.savePreset('Nope', 4), /read-only/);
    assert.equal(api.calls.some(entry => entry.name === 'setPreset'), false);
});

test('detection reports an empty capability as unsupported', async () => {
    const { api, controller } = create();
    api.config.capability = {};
    const result = await controller.detect();
    assert.equal(result.state, 'unsupported');
    assert.match(result.error || '', /no pan, tilt or zoom/);
    assert.equal(controller.getCapability().pan, false);
});

test('concurrent detection calls share one run', async () => {
    const { controller } = create();
    const first = controller.detect();
    const second = controller.detect();
    assert.equal(first, second);
    await first;
    assert.equal(controller.getState(), 'ready');
});

test('a disposed controller does not detect or move', async () => {
    const { api, controller } = create();
    controller.dispose();
    const result = await controller.detect();
    assert.equal(result.state, 'error');
    assert.match(result.error || '', /disposed/);
    await assert.rejects(
        controller.command({ movement: 'Relative', pan: 0.1, tilt: 0 }),
        /disposed/,
    );
    await controller.stop();
    await controller.forceStop();
    assert.equal(api.calls.some(entry => entry.name === 'relativeMove'), false);
    assert.equal(api.calls.some(entry => entry.name === 'stop'), false);
});

test('optional tour, status and model read failures do not fail detection', async () => {
    const { api, controller } = create();
    api.failTours = new VigiError('tour read failed', 'transport');
    api.failStatus = new VigiError('status read failed', 'transport');
    const result = await controller.detect();
    assert.equal(result.state, 'ready');
    assert.equal(controller.getTours().length, 0);
    assert.equal(controller.getStatus(), undefined);
    assert.equal(controller.getOptionalErrors().filter(entry => entry.startsWith('tours:')).length, 1);
    assert.equal(controller.getOptionalErrors().filter(entry => entry.startsWith('status:')).length, 1);
    assert.equal(api.configCalls, 1);
});

test('a protocol failure during the optional model read stops detection', async () => {
    const { api, controller } = create();
    api.failDeviceInfo = new VigiError('non-VIGI JSON response', 'protocol');
    const result = await controller.detect();
    assert.equal(result.state, 'error');
    assert.equal(api.configCalls, 0);
    assert.equal(controller.getOptionalErrors().some(entry => entry.startsWith('device info:')), true);
});

test('profile and toggle changes recompute capability without re-detecting', async () => {
    const { api, controller } = create();
    await controller.detect();
    assert.equal(controller.getCapability().presets, true);

    controller.setProfile('pan-tilt');
    assert.equal(controller.getCapability().presets, false);
    assert.equal(controller.getCapability().pan, true);

    controller.setProfile('disabled');
    assert.equal(controller.getCapability().pan, false);

    controller.setProfile('custom');
    controller.setToggles({ tilt: false });
    assert.equal(controller.getCapability().tilt, false);
    assert.equal(controller.getCapability().pan, true);
    assert.equal(api.configCalls, 1);
});

test('controller options are clamped and empty home preset clears the setting', async () => {
    const { controller } = create({
        defaultSpeed: 4,
        continuousTimeoutMs: 0,
        stopGraceMs: -10,
        homePreset: '3',
    });
    controller.setOptions({ homePreset: '' });
    await controller.detect();
    await controller.command({
        movement: 'Continuous',
        pan: 0.5,
        tilt: 0,
        speed: { pan: 1 },
        timeout: 50,
    });
    const call = (controller as any).api.calls.find((entry: any) => entry.name === 'continuousMove');
    assert.equal(call.args.timeout, 100);
    assert.equal(call.args.pan, 0.5);
});

test('preset names are matched case-insensitively and an empty preset is rejected', async () => {
    const { api, controller } = create();
    await controller.detect();
    await controller.command({ movement: 'Preset', preset: 'cHaRlIe pOiNt' });
    assert.equal(api.calls.find(entry => entry.name === 'gotoPreset')?.args, '3');
    await assert.rejects(controller.command({ movement: 'Preset' }), /No preset was selected/);
});

test('continuous movement uses the configured default and clamps the maximum timeout', async () => {
    const { api, controller } = create({ continuousTimeoutMs: 2000 });
    await controller.detect();
    await controller.command({ movement: 'Continuous', pan: 0.5, tilt: 0 });
    await controller.command({ movement: 'Continuous', pan: -0.5, tilt: 0, timeout: 999999 });
    const calls = api.calls.filter(entry => entry.name === 'continuousMove');
    assert.equal(calls[0].args.timeout, 2000);
    assert.equal(calls[1].args.timeout, 180000);
});

test('absolute movement uses the current position and rejects a missing status', async () => {
    const { api, controller } = create();
    await controller.detect();
    await controller.command({ movement: 'Absolute', tilt: 0.2 });
    const absolute = api.calls.find(entry => entry.name === 'absoluteMove')?.args;
    assert.equal(absolute.pan, Number(fixture.status.position_pan));
    assert.equal(absolute.tilt, 0.2);

    api.failStatus = new VigiError('status unavailable', 'transport');
    await assert.rejects(
        controller.command({ movement: 'Absolute', pan: 0.2 }),
        /current PTZ position is unavailable/,
    );
    assert.equal(api.calls.filter(entry => entry.name === 'absoluteMove').length, 1);
});

test('relative movement can be disabled independently of pan/tilt', async () => {
    const { api, controller } = create({ profile: 'custom', toggles: { relative: false } });
    await controller.detect();
    await assert.rejects(
        controller.command({ movement: 'Relative', pan: 0.1, tilt: 0 }),
        /Relative movement is disabled/,
    );
    assert.equal(api.calls.some(entry => entry.name === 'relativeMove'), false);
});

test('an explicit stop cancels a pending continuous watchdog', async () => {
    const { api, controller } = create({ continuousTimeoutMs: 100, stopGraceMs: 0 });
    await controller.detect();
    await controller.command({ movement: 'Continuous', pan: 0.5, tilt: 0 });
    await controller.stop();
    await new Promise(resolve => setTimeout(resolve, 250));
    assert.equal(api.calls.filter(entry => entry.name === 'stop').length, 1);
});

test('stop does nothing when the camera has no inferred movement command', async () => {
    const { api, controller } = create();
    api.config.capability.absolute_move_supported = '0';
    api.config.capability.relative_move_supported = '0';
    api.config.capability.continuous_move_supported = '0';
    await controller.detect();
    await controller.stop();
    await controller.forceStop();
    assert.equal(api.calls.some(entry => entry.name === 'stop'), false);
});

test('preset save validates names, free slots and explicit ids', async () => {
    const { api, controller } = create();
    api.config.capability.preset_number_max = '2';
    await controller.detect();
    await assert.rejects(controller.savePreset('x'.repeat(129)), /too long/);
    await assert.rejects(controller.savePreset('No slot'), /No free preset slot/);
    await assert.rejects(controller.savePreset('Bad', 3), /between 1 and 2/);
    assert.equal(api.calls.some(entry => entry.name === 'setPreset'), false);
});

test('preset delete and rename refresh failures update the local list', async () => {
    const { api, controller } = create();
    await controller.detect();
    api.failPresets = new VigiError('refresh failed', 'transport');
    const deleted = await controller.deletePreset('3');
    assert.equal(deleted.id, '3');
    assert.equal(controller.getPresets().some(preset => preset.id === '3'), false);
    assert.equal(controller.getOptionalErrors().some(entry => entry.startsWith('preset refresh after delete:')), true);

    await controller.renamePreset('2', 'Side yard');
    assert.equal(controller.getPresets().find(preset => preset.id === '2')?.name, 'Side yard');
    assert.equal(controller.getOptionalErrors().some(entry => entry.startsWith('preset refresh after rename:')), true);
});

test('preset rename validates the name before writing', async () => {
    const { api, controller } = create();
    await controller.detect();
    await assert.rejects(controller.renamePreset('2', '  '), /name is required/);
    await assert.rejects(controller.renamePreset('2', 'x'.repeat(129)), /too long/);
    assert.equal(api.calls.some(entry => entry.name === 'setPreset'), false);
});

test('preset and tour refresh reject cameras that do not support them', async () => {
    const { api, controller } = create();
    api.config.capability.preset_supported = '0';
    api.config.capability.tour_supported = '0';
    await controller.detect();
    await assert.rejects(controller.refreshPresets(), /does not support presets/);
    await assert.rejects(controller.refreshTours(), /does not support tours/);
});

test('tour actions validate the action and tolerate a refresh failure', async () => {
    const { api, controller } = create();
    await controller.detect();
    await assert.rejects(controller.operateTour(1, 'bogus' as any), /Invalid tour action/);
    api.failTours = new VigiError('tour refresh failed', 'transport');
    await controller.operateTour(1, 'stop');
    assert.equal(controller.getOptionalErrors().some(entry => entry.startsWith('tour refresh after action:')), true);
});

test('tour edit refresh failure keeps the local name and recurrence', async () => {
    const { api, controller } = create();
    await controller.detect();
    const original = api.getTours.bind(api);
    api.getTours = async () => {
        throw new VigiError('tour refresh failed', 'transport');
    };
    await controller.modifyTour(1, 'Night', 4, 60000);
    assert.equal(controller.getTours()[0].name, 'Night');
    assert.equal(controller.getTours()[0].recurringTimes, 4);
    assert.equal(controller.getTours()[0].recurringDuration, 60000);
    assert.equal(controller.getOptionalErrors().some(entry => entry.startsWith('tour refresh after save:')), true);
    api.getTours = original;
});

test('disabled park configuration does not require an existing action target', async () => {
    const { api, controller } = create();
    await controller.detect();
    await controller.savePark({ enabled: false, parkTime: 30, actionMode: 'preset', actionId: 0, type: 'id' });
    assert.equal(api.calls.some(entry => entry.name === 'setParkConfig'), true);
    assert.equal(controller.isParkConfigLoaded(), true);
});

test('park save rejects invalid ids and times, and disabled profiles reject park actions', async () => {
    const { api, controller } = create();
    await controller.detect();
    await assert.rejects(
        controller.savePark({ enabled: false, parkTime: Number.NaN, actionMode: 'preset', actionId: 0, type: 'id' }),
        /Park time must be between/,
    );
    await assert.rejects(
        controller.savePark({ enabled: false, parkTime: 30, actionMode: 'preset', actionId: -1, type: 'id' }),
        /valid park action id/,
    );

    const disabled = create({ profile: 'custom', toggles: { park: false, calibration: false } });
    await disabled.controller.detect();
    await assert.rejects(disabled.controller.savePark({ enabled: false, parkTime: 30, actionMode: 'preset', actionId: 0, type: 'id' }), /Park is disabled/);
    await assert.rejects(disabled.controller.quickPark(), /Park is disabled/);
    await assert.rejects(disabled.controller.calibrate(), /Calibration is disabled/);
    assert.equal(api.calls.some(entry => entry.name === 'setParkConfig' && entry.args.enabled), false);
});

test('detection rejects a config without a capability object', async () => {
    const { api, controller } = create();
    api.config = { basic_config: api.config.basic_config };
    const result = await controller.detect();
    assert.equal(result.state, 'error');
    assert.match(result.error || '', /capability object/);
});

test('a camera without park support does not keep a park configuration', async () => {
    const { api, controller } = create();
    api.config.capability.park_supported = '0';
    await controller.detect();
    assert.equal(controller.getParkConfig(), undefined);
    assert.equal(controller.isParkConfigLoaded(), false);
    await assert.rejects(controller.quickPark(), /Park is disabled/);
});

test('zoom movement maps normalized positions and velocities', async () => {
    const { api, controller } = create();
    api.config.capability.position_zoom_range = ['1.000000', '11.000000'];
    api.config.capability.speed_zoom_max = '2.000000';
    await controller.detect();
    await controller.command({ movement: 'Absolute', pan: 0, tilt: 0, zoom: 0.5, speed: { zoom: 0.5 } });
    await controller.command({ movement: 'Relative', pan: 0, tilt: 0, zoom: 0.25, speed: { zoom: 0.5 } });
    await controller.command({ movement: 'Continuous', pan: 0, tilt: 0, zoom: 0.5, speed: { zoom: 0.5 } });
    assert.equal(api.calls.find(entry => entry.name === 'absoluteMove')?.args.zoom, 6);
    assert.equal(api.calls.find(entry => entry.name === 'absoluteMove')?.args.speedZoom, 1);
    assert.equal(api.calls.find(entry => entry.name === 'relativeMove')?.args.zoom, 0.25);
    assert.equal(api.calls.find(entry => entry.name === 'continuousMove')?.args.zoom, 0.25);
});

test('preset delete and rename reject unknown ids and tours reject out-of-range ids', async () => {
    const { api, controller } = create();
    await controller.detect();
    await assert.rejects(controller.deletePreset('99'), /was not found/);
    await assert.rejects(controller.renamePreset('99', 'Name'), /was not found/);
    await assert.rejects(controller.operateTour(0, 'start'), /Invalid tour id/);
    await assert.rejects(controller.operateTour(9, 'start'), /Invalid tour id/);
    await assert.rejects(controller.modifyTour(9, 'Name'), /Invalid tour id/);
    assert.equal(api.calls.some(entry => entry.name === 'setPreset'), false);
    assert.equal(api.calls.some(entry => entry.name === 'operateTour'), false);
    assert.equal(api.calls.some(entry => entry.name === 'modifyTour'), false);
});

test('a zoom-disabled profile holds the current zoom instead of zooming out', async () => {
    const { api, controller } = create({ profile: 'custom', toggles: { zoom: false } });
    api.config.capability.position_zoom_range = ['1.000000', '11.000000'];
    api.status = { ...api.status, position_zoom: '7.000000' };
    await controller.detect();
    await controller.command({ movement: 'Absolute', pan: 0.2, tilt: 0.3 });
    const absolute = api.calls.find(entry => entry.name === 'absoluteMove')?.args;
    assert.equal(absolute.zoom, 7);
    // The held zoom axis keeps its camera speed; only a camera without a zoom
    // axis must receive speed_zoom 0.
    assert.equal(absolute.speedZoom, 0.5);
});

test('zoom-only absolute movement sends 0 for axes the camera does not have', async () => {
    const { api, controller } = create();
    api.config.capability = {
        position_zoom_range: ['1.000000', '11.000000'],
        speed_zoom_max: '2.000000',
        absolute_move_supported: '1',
        relative_move_supported: '1',
        continuous_move_supported: '1',
    };
    await controller.detect();
    assert.equal(controller.getCapability().pan, false);
    assert.equal(controller.getCapability().tilt, false);
    assert.equal(controller.getCapability().zoom, true);

    await controller.command({ movement: 'Absolute', zoom: 0.5 });
    const absolute = api.calls.find(entry => entry.name === 'absoluteMove')?.args;
    assert.equal(absolute.pan, 0);
    assert.equal(absolute.tilt, 0);
    assert.equal(absolute.zoom, 6);
    assert.equal(absolute.speedPan, 0);
    assert.equal(absolute.speedTilt, 0);
    assert.equal(absolute.speedZoom, 1);
    // No pan/tilt status read is needed for axes the camera does not have.
    assert.equal(api.calls.some(entry => entry.name === 'getPtzStatus'), false);
});

test('tour stop/pause remains available when the profile disables tours', async () => {
    const { api, controller } = create({ profile: 'pan-tilt' });
    await controller.detect();
    await assert.rejects(controller.operateTour(1, 'start'), /Tours are disabled/);
    await controller.operateTour(1, 'stop');
    await controller.operateTour(1, 'pause');
    assert.deepEqual(
        api.calls.filter(entry => entry.name === 'operateTour').map(entry => entry.args),
        [{ id: 1, action: 'stop' }, { id: 1, action: 'pause' }],
    );
});

test('tour stop/pause remains available when every axis is off', async () => {
    const { api, controller } = create({
        profile: 'custom',
        toggles: { pan: false, tilt: false, zoom: false },
    });
    await controller.detect();
    assert.equal(controller.getCapability().tours, false);
    await assert.rejects(controller.operateTour(1, 'start'), /Tours are disabled/);
    await controller.operateTour(1, 'stop');
    assert.equal(api.calls.some(entry => entry.name === 'operateTour' && entry.args.action === 'stop'), true);
});

test('tour stop/pause remains available when the tours toggle is off', async () => {
    const { api, controller } = create({ profile: 'custom', toggles: { tours: false } });
    await controller.detect();
    await assert.rejects(controller.operateTour(1, 'start'), /Tours are disabled/);
    await controller.operateTour(1, 'pause');
    assert.equal(api.calls.some(entry => entry.name === 'operateTour' && entry.args.action === 'pause'), true);
});

test('tour stop/pause works when the tour list failed to load; start is gated', async () => {
    const { api, controller } = create();
    api.failTours = new VigiError('tour read failed', 'transport');
    await controller.detect();
    await assert.rejects(controller.operateTour(1, 'start'), /tour list is unavailable/);
    await controller.operateTour(1, 'stop');
    await controller.operateTour(1, 'pause');
    assert.equal(api.calls.filter(entry => entry.name === 'operateTour').length, 2);
    await assert.rejects(controller.operateTour(9, 'stop'), /Invalid tour id/);
});

test('tour start, quick park and calibration supersede an earlier continuous watchdog', async () => {
    for (const action of ['tour', 'park', 'calibrate'] as const) {
        const { api, controller } = create({ continuousTimeoutMs: 100, stopGraceMs: 0 });
        await controller.detect();
        await controller.command({ movement: 'Continuous', pan: 0.5, tilt: 0, timeout: 100 });
        if (action === 'tour')
            await controller.operateTour(1, 'start');
        else if (action === 'park')
            await controller.quickPark();
        else
            await controller.calibrate();
        await new Promise(resolve => setTimeout(resolve, 250));
        assert.equal(api.calls.some(entry => entry.name === 'stop'), false, `${action} must clear the watchdog`);
    }
});

test('a slow tour start, quick park or calibration is not stopped by the previous watchdog', async () => {
    for (const action of ['tour', 'park', 'calibrate'] as const) {
        const { api, controller } = create({ continuousTimeoutMs: 150, stopGraceMs: 0 });
        await controller.detect();
        await controller.command({ movement: 'Continuous', pan: 0.5, tilt: 0, timeout: 150 });

        const gate = deferred();
        let cameraCall: Promise<void>;
        if (action === 'tour') {
            api.tourGate = gate.promise;
            cameraCall = controller.operateTour(1, 'start');
        }
        else if (action === 'park') {
            api.quickParkGate = gate.promise;
            cameraCall = controller.quickPark();
        }
        else {
            api.calibrateGate = gate.promise;
            cameraCall = controller.calibrate();
        }

        const expectedCall = action === 'tour' ? 'operateTour' : action === 'park' ? 'quickPark' : 'calibrate';
        await waitFor(() => api.calls.some(entry => entry.name === expectedCall));
        // Let the old continuous watchdog expire while the camera call is
        // still in flight. It must already have been superseded.
        await new Promise(resolve => setTimeout(resolve, 250));
        assert.equal(
            api.calls.some(entry => entry.name === 'stop'),
            false,
            `${action} must supersede the watchdog before the camera call`,
        );

        gate.resolve();
        await cameraCall;
        await new Promise(resolve => setTimeout(resolve, 150));
        assert.equal(api.calls.some(entry => entry.name === 'stop'), false);
    }
});

test('tour stop and pause do not cancel an unrelated continuous watchdog', async () => {
    for (const action of ['stop', 'pause'] as const) {
        const { api, controller } = create({ continuousTimeoutMs: 150, stopGraceMs: 0 });
        await controller.detect();
        await controller.command({ movement: 'Continuous', pan: 0.5, tilt: 0, timeout: 150 });
        await controller.operateTour(1, action);
        await waitFor(() => api.calls.some(entry => entry.name === 'stop'));
        assert.equal(
            api.calls.some(entry => entry.name === 'stop'),
            true,
            `tour ${action} must not clear the continuous watchdog`,
        );
    }
});

test('disabling the profile stops an active movement', async () => {
    const { api, controller } = create({ continuousTimeoutMs: 5000, stopGraceMs: 0 });
    await controller.detect();
    await controller.command({ movement: 'Continuous', pan: 0.5, tilt: 0 });
    assert.equal(api.calls.some(entry => entry.name === 'stop'), false);

    controller.setProfile('disabled');
    await waitFor(() => api.calls.some(entry => entry.name === 'stop'));
    assert.equal(api.calls.some(entry => entry.name === 'stop'), true);
});

test('disabling every movement axis by toggle stops an active movement', async () => {
    const { api, controller } = create({ continuousTimeoutMs: 5000, stopGraceMs: 0, profile: 'custom' });
    await controller.detect();
    await controller.command({ movement: 'Continuous', pan: 0.5, tilt: 0 });
    controller.setToggles({ pan: false, tilt: false, zoom: false });
    await waitFor(() => api.calls.some(entry => entry.name === 'stop'));
    assert.equal(controller.getCapability().pan, false);
});

test('unknown movement strings are rejected instead of falling back to relative', async () => {
    const { api, controller } = create();
    await controller.detect();
    await assert.rejects(
        controller.command({ movement: 'Orbit', pan: 0.1, tilt: 0 }),
        /Unknown PTZ movement/,
    );
    assert.equal(api.calls.some(entry => entry.name === 'relativeMove'), false);
});

test('tour names are capped at 256 characters', async () => {
    const { api, controller } = create();
    await controller.detect();
    await assert.rejects(controller.modifyTour(1, 'x'.repeat(257)), /maximum 256/);
    assert.equal(api.calls.some(entry => entry.name === 'modifyTour'), false);
});

test('a non-numeric preset id is rejected for rename', async () => {
    const { api, controller } = create();
    api.presets.push({ id: 'door', name: 'Door', readOnly: false });
    await controller.detect();
    await assert.rejects(controller.renamePreset('door', 'Hotel Point'), /non-numeric id/);
    assert.equal(api.calls.some(entry => entry.name === 'setPreset'), false);
});

test('empty status position strings are unavailable, not zero', async () => {
    const { api, controller } = create();
    api.status = { position_pan: '', position_tilt: '0.200000', status_pan: 'idle' };
    await controller.detect();
    await assert.rejects(
        controller.command({ movement: 'Absolute', tilt: 0.3 }),
        /current pan position is unavailable/,
    );
    assert.equal(api.calls.some(entry => entry.name === 'absoluteMove'), false);
});

test('a successful preset/tour refresh clears earlier optional read errors', async () => {
    const { api, controller } = create();
    api.failPresets = new VigiError('preset read failed', 'transport');
    api.failTours = new VigiError('tour read failed', 'transport');
    await controller.detect();
    assert.equal(controller.getOptionalErrors().some(entry => entry.startsWith('presets:')), true);
    assert.equal(controller.getOptionalErrors().some(entry => entry.startsWith('tours:')), true);

    api.failPresets = undefined;
    api.failTours = undefined;
    await controller.refreshPresets();
    await controller.refreshTours();
    assert.equal(controller.getOptionalErrors().some(entry => entry.startsWith('presets:')), false);
    assert.equal(controller.getOptionalErrors().some(entry => entry.startsWith('tours:')), false);
});

test('an explicit-id save with an unknown list marks the list as locally mutated', async () => {
    const { api, controller } = create();
    api.failPresets = new VigiError('preset read failed', 'transport');
    await controller.detect();
    assert.equal(controller.isPresetListKnown(), false);
    assert.equal(controller.wasPresetListMutated(), false);

    const saved = await controller.savePreset('Explicit', 9);
    assert.equal(saved.id, 9);
    assert.equal(controller.wasPresetListMutated(), true);
    assert.equal(controller.isPresetListKnown(), false);
    assert.equal(controller.getPresets().some(preset => preset.id === '9'), true);
});

test('absolute movement rechecks policy after its status read, including partially disabled axes', async t => {
    for (const disable of ['profile', 'axis'] as const) {
        const { api, controller } = create({ profile: 'custom' });
        t.after(() => controller.dispose());
        await controller.detect();
        const gate = deferred();
        t.after(gate.resolve);
        let reading = false;
        api.getPtzStatus = async () => {
            reading = true;
            await gate.promise;
            return fixture.status;
        };
        const rejected = assert.rejects(controller.command({ movement: 'Absolute', pan: 0.4 }), /cancelled/);
        await waitFor(() => reading);
        if (disable === 'profile')
            controller.setProfile('disabled');
        else
            controller.setToggles({ pan: false });
        gate.resolve();
        await rejected;
        assert.equal(api.calls.some(call => call.name === 'absoluteMove'), false);
    }
});

test('absolute movement rechecks the connection guard after status resolves', async t => {
    const { api, controller } = create();
    t.after(() => controller.dispose());
    await controller.detect();
    const gate = deferred();
    t.after(gate.resolve);
    let reading = false;
    let valid = true;
    api.getPtzStatus = async () => {
        reading = true;
        await gate.promise;
        return fixture.status;
    };
    const rejected = assert.rejects(controller.command({ movement: 'Absolute', pan: 0.4 }, () => {
        if (!valid)
            throw new VigiError('connection changed', 'config');
    }), /connection changed/);
    await waitFor(() => reading);
    valid = false;
    gate.resolve();
    await rejected;
    assert.equal(api.calls.some(call => call.name === 'absoluteMove'), false);
});

test('zero release stops immediately behind a blocked configuration write', async t => {
    const { api, controller } = create();
    t.after(() => controller.dispose());
    await controller.detect();
    await controller.command({ movement: 'Continuous', pan: 0.5, timeout: 180000 });
    const gate = deferred();
    t.after(gate.resolve);
    let writing = false;
    api.setPreset = async () => {
        writing = true;
        await gate.promise;
    };
    const write = controller.savePreset('Gated', 6);
    await waitFor(() => writing);
    const stop = controller.command({ movement: 'Continuous', pan: 0, tilt: 0, zoom: 0 });
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(api.calls.filter(call => call.name === 'stop').length, 1);
    gate.resolve();
    await Promise.all([write, stop]);
});

test('zero release remains available after disabling its movement mode or profile', async t => {
    for (const disable of ['mode', 'profile'] as const) {
        const { api, controller } = create({ profile: 'custom' });
        t.after(() => controller.dispose());
        await controller.detect();
        await controller.command({ movement: 'Continuous', pan: 0.5 });
        if (disable === 'mode')
            controller.setToggles({ continuous: false, relative: false });
        else
            controller.setProfile('disabled');
        const before = api.calls.filter(call => call.name === 'stop').length;
        await controller.command({ movement: 'Continuous', pan: 0 });
        await controller.command({ movement: 'Relative', pan: 0 });
        assert.equal(api.calls.filter(call => call.name === 'stop').length, before + 2);
    }
});

test('non-finite zero-release parameters are rejected instead of taking the safety-stop shortcut', async t => {
    const { api, controller } = create();
    t.after(() => controller.dispose());
    await controller.detect();
    await assert.rejects(controller.command({ movement: 'Continuous', pan: 0, speed: { pan: NaN } }), /finite/);
    await assert.rejects(controller.command({ movement: 'Relative', tilt: 0, timeout: Infinity }), /finite/);
    assert.equal(api.calls.some(call => call.name === 'stop'), false);
});

for (const action of ['stop', 'pause'] as const) {
    test(`tour ${action} cancels earlier queued starts of that tour, not other tours or later starts`, async t => {
        const { api, controller } = create();
        api.tours.push({ id: 2, name: 'Second' });
        t.after(() => controller.dispose());
        await controller.detect();
        const gate = deferred();
        t.after(gate.resolve);
        let writing = false;
        api.setPreset = async () => {
            writing = true;
            await gate.promise;
        };
        const write = controller.savePreset('Gated', 6);
        await waitFor(() => writing);
        const cancelled = assert.rejects(controller.operateTour(1, 'start'), /cancelled/);
        const other = controller.operateTour(2, 'start');
        await controller.operateTour(1, action);
        assert.equal(api.calls.some(call => call.name === 'operateTour' && call.args.action === action), true);
        const later = controller.operateTour(1, 'start');
        gate.resolve();
        await Promise.all([write, cancelled, other, later]);
        assert.deepEqual(api.calls.filter(call => call.name === 'operateTour').map(call => call.args), [
            { id: 1, action }, { id: 2, action: 'start' }, { id: 1, action: 'start' },
        ]);
    });
}

test('the continuous watchdog is not blocked by a slow preset write', async t => {
    const { api, controller } = create({ continuousTimeoutMs: 100, stopGraceMs: 0 });
    t.after(() => controller.dispose());
    await controller.detect();
    await controller.command({ movement: 'Continuous', pan: 0.5 });
    const gate = deferred();
    t.after(gate.resolve);
    api.setPreset = async () => gate.promise;
    const write = controller.savePreset('Gated', 6);
    await waitFor(() => api.calls.some(call => call.name === 'stop'));
    gate.resolve();
    await write;
});

test('a movement submitted after a priority stop waits for its acknowledgement', async t => {
    const { api, controller } = create();
    t.after(() => controller.dispose());
    await controller.detect();
    const gate = deferred();
    t.after(gate.resolve);
    let stopping = false;
    api.stop = async () => {
        stopping = true;
        await gate.promise;
    };
    const stop = controller.command({ movement: 'Continuous', pan: 0 });
    await waitFor(() => stopping);
    const movement = controller.command({ movement: 'Relative', pan: 0.2 });
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(api.calls.some(call => call.name === 'relativeMove'), false);
    gate.resolve();
    await Promise.all([stop, movement]);
    assert.equal(api.calls.filter(call => call.name === 'relativeMove').length, 1);
});

test('a slow absolute acknowledgement is not interrupted by the old continuous watchdog', async t => {
    const { api, controller } = create({ continuousTimeoutMs: 100, stopGraceMs: 0 });
    t.after(() => controller.dispose());
    await controller.detect();
    await controller.command({ movement: 'Continuous', pan: 0.5 });
    const gate = deferred();
    t.after(gate.resolve);
    let moving = false;
    api.absoluteMove = async () => {
        moving = true;
        await gate.promise;
    };
    const movement = controller.command({ movement: 'Absolute', pan: 0.3, tilt: 0.2 });
    await waitFor(() => moving);
    await new Promise(resolve => setTimeout(resolve, 150));
    assert.equal(api.calls.some(call => call.name === 'stop'), false);
    gate.resolve();
    await movement;
});

test('a rejected replacement movement restores the earlier continuous watchdog', async t => {
    for (const action of ['absolute', 'tour', 'park', 'calibrate'] as const) {
        const { api, controller } = create({ continuousTimeoutMs: 100, stopGraceMs: 0 });
        t.after(() => controller.dispose());
        await controller.detect();
        await controller.command({ movement: 'Continuous', pan: 0.5 });
        const fail = async () => { throw new VigiError('camera busy', 'camera', { code: -64302 }); };
        api.absoluteMove = fail;
        api.operateTour = fail;
        api.quickPark = fail;
        api.calibrate = fail;
        const replacement = action === 'absolute'
            ? controller.command({ movement: 'Absolute', pan: 0.2, tilt: 0.2 })
            : action === 'tour'
                ? controller.operateTour(1, 'start')
                : action === 'park' ? controller.quickPark() : controller.calibrate();
        await assert.rejects(replacement, /camera busy/);
        await waitFor(() => api.calls.some(call => call.name === 'stop'));
    }
});

test('a failed preset refresh invalidates auto-id allocation even with a recent successful list', async t => {
    const { api, controller } = create();
    t.after(() => controller.dispose());
    await controller.detect();
    api.failPresets = new VigiError('bad preset response', 'protocol');
    await assert.rejects(controller.refreshPresets());
    await assert.rejects(controller.savePreset('Do not guess'), /preset list is unavailable/);
    assert.equal(api.calls.some(call => call.name === 'setPreset'), false);
});

for (const method of ['getPresets', 'getTours', 'getParkConfig', 'getPtzStatus'] as const) {
    test(`authentication failure in optional ${method} stops detection immediately`, async t => {
        for (const error of [new VigiError('bad password', 'auth'), new VigiError('expired', 'camera', { code: -40401 })]) {
            const { api, controller } = create();
            t.after(() => controller.dispose());
            api.omitParkConfig = true;
            const reads: string[] = [];
            for (const name of ['getPresets', 'getTours', 'getParkConfig', 'getPtzStatus'] as const) {
                const original = api[name].bind(api);
                (api as any)[name] = async () => {
                    reads.push(name);
                    if (name === method)
                        throw error;
                    return original();
                };
            }
            const result = await controller.detect();
            assert.equal(result.state, 'error');
            assert.equal(reads[reads.length - 1], method, 'no later optional reads may consume another login');
        }
    });
}
