import assert from 'node:assert/strict';
import Module from 'node:module';
import test, { TestContext } from 'node:test';
import fixture from './fixtures/c540w.json';
import { PtzSession, PtzSessionClient } from '../src/ptz-session';
import { VigiError } from '../src/vigi-error';
import { parsePresets } from '../src/vigi-types';

// Exercise the real adapter and SDK StorageSettings without a Scrypted host.
// Only the host-owned base classes/event bus are replaced. Keep the loader
// override scoped to module loading; other tests run in separate test processes.
const loader = Module as typeof Module & { _load: (...args: any[]) => any };
const originalLoad = loader._load;
const hostSdk = {
    deviceManager: { onMixinEvent: async () => {} },
    systemManager: {},
};
let Mixin: typeof import('../src/ptz-mixin').TpLinkPtzMixin;
try {
    loader._load = function(this: unknown, id: string, ...args: any[]) {
        if (id === '@scrypted/sdk' || id === '.' && args[0]?.filename?.includes('/@scrypted/sdk/')) {
            return {
                __esModule: true,
                default: hostSdk,
                ScryptedDeviceBase: class {},
                ScryptedInterface: { Settings: 'Settings' },
                ScryptedDeviceType: {},
            };
        }
        if (id === '@scrypted/sdk/settings-mixin') {
            return {
                SettingsMixinDeviceBase: class {
                    constructor(options: unknown) { Object.assign(this, options); }
                    async onDeviceEvent() {}
                },
            };
        }
        return originalLoad.call(this, id, ...args);
    };
    Mixin = require('../src/ptz-mixin').TpLinkPtzMixin;
}
finally {
    loader._load = originalLoad;
}

function deferred() {
    let resolve!: () => void;
    const promise = new Promise<void>(res => { resolve = res; });
    return { promise, resolve };
}

class AdapterClient implements PtzSessionClient {
    writes: string[] = [];
    relativeGate?: Promise<void>;
    presetGate?: Promise<void>;
    failPreset?: VigiError;
    async getDeviceInfo() { return fixture.device_info; }
    async getPtzConfig() { return { capability: fixture.capability, park_config: fixture.park_config }; }
    async getParkConfig() { return fixture.park_config; }
    async getPresets() { return parsePresets(fixture.presets); }
    async getTours() { return fixture.tours; }
    async getPtzStatus() { return fixture.status; }
    async absoluteMove() {}
    async relativeMove() { await this.relativeGate; }
    async continuousMove() {}
    async stop() {}
    async gotoHome() {}
    async gotoPreset() {}
    async setPreset() {
        if (this.failPreset)
            throw this.failPreset;
        this.writes.push('setPreset');
        await this.presetGate;
    }
    async removePreset() { this.writes.push('removePreset'); }
    async operateTour() { this.writes.push('operateTour'); }
    async modifyTour() { this.writes.push('modifyTour'); }
    async setParkConfig() { this.writes.push('setParkConfig'); }
    async quickPark() { this.writes.push('quickPark'); }
    async calibrate() { this.writes.push('calibrate'); }
    close() {}
}

async function createTestMixin(t: TestContext) {
    const items = new Map<string, string>([
        ['autoDetect', 'false'],
        ['allowCameraWrites', 'true'],
        ['presetName', 'New preset'],
        ['presetId', '6'],
        ['renamePreset', '1'],
        ['renamePresetName', 'Renamed'],
        ['deletePreset', '1'],
        ['tourSelection', '1'],
        ['tourName', 'Renamed tour'],
    ]);
    const storage = {
        getItem: (key: string) => items.get(key),
        setItem: (key: string, value: string) => { items.set(key, value); },
        removeItem: (key: string) => { items.delete(key); },
    };
    const quiet = { log() {}, warn() {}, error() {} };
    const mixin = new Mixin({
        storage,
        console: quiet,
        mixinDevice: { getSettings: async () => [] },
        group: 'TP-Link PTZ',
        groupKey: 'tplink-ptz',
    } as any);
    await (mixin as any).session.dispose();
    const api = new AdapterClient();
    const session = new PtzSession({
        storage,
        getConnection: async () => ({ host: 'camera', port: 443, username: 'admin', password: 'secret', channel: 0 }),
        getControllerOptions: () => (mixin as any).getControllerOptions(),
        createClient: () => api,
        console: quiet,
        onStateChanged: () => (mixin as any).syncFromSession(),
    });
    (mixin as any).session = session;
    t.after(() => mixin.dispose());
    await session.detect();
    return { mixin, session, api, storage };
}

for (const action of [
    'savePreset', 'renamePresetButton', 'deletePresetButton', 'applyTour',
    'saveTour', 'savePark', 'quickPark', 'calibrate',
]) {
    test(`revoking Allow Camera Writes prevents queued ${action}`, async t => {
        const { mixin, session, api } = await createTestMixin(t);
        const gate = deferred();
        t.after(gate.resolve);
        api.relativeGate = gate.promise;
        const movement = session.command({ movement: 'Relative', pan: 0.1 });
        await new Promise(resolve => setImmediate(resolve));
        const rejected = assert.rejects(mixin.putMixinSetting(action, undefined), /Enable "Allow Camera Writes"/);
        await new Promise(resolve => setImmediate(resolve));
        await mixin.putMixinSetting('allowCameraWrites', false);
        gate.resolve();
        await Promise.all([movement, rejected]);
        assert.deepEqual(api.writes, []);
    });
}

test('write permission is rechecked after the auto-id pre-write preset refresh', async t => {
    const { mixin, session, api, storage } = await createTestMixin(t);
    storage.setItem('presetId', '0');
    (session.getController() as any).presetsLoadedAt = 0;
    const gate = deferred();
    t.after(gate.resolve);
    api.getPresets = async () => {
        await gate.promise;
        return parsePresets(fixture.presets);
    };
    const rejected = assert.rejects(mixin.putMixinSetting('savePreset', undefined), /Enable "Allow Camera Writes"/);
    await new Promise(resolve => setImmediate(resolve));
    await mixin.putMixinSetting('allowCameraWrites', false);
    gate.resolve();
    await rejected;
    assert.deepEqual(api.writes, []);
});

test('a queued write cancelled by connection settings cannot repopulate cleared UI errors/history', async t => {
    const { mixin, session, api } = await createTestMixin(t);
    const gate = deferred();
    t.after(gate.resolve);
    api.relativeGate = gate.promise;
    const movement = assert.rejects(session.command({ movement: 'Relative', pan: 0.1 }), /connection changed/);
    await new Promise(resolve => setImmediate(resolve));
    const write = assert.rejects(mixin.putMixinSetting('savePreset', undefined), /connection changed/);
    await new Promise(resolve => setImmediate(resolve));
    await mixin.putMixinSetting('host', 'replacement-camera');
    gate.resolve();
    await Promise.all([movement, write]);
    assert.equal(session.getLastErrorText(), undefined);
    assert.equal((mixin as any).lastWriteText, undefined);
    assert.deepEqual(api.writes, []);
});

test('a late successful write cannot publish success for the replacement connection', async t => {
    const { mixin, session, api } = await createTestMixin(t);
    const gate = deferred();
    t.after(gate.resolve);
    api.presetGate = gate.promise;
    const write = assert.rejects(mixin.putMixinSetting('savePreset', undefined), /connection changed/);
    await new Promise(resolve => setImmediate(resolve));
    assert.deepEqual(api.writes, ['setPreset']);
    await mixin.putMixinSetting('host', 'replacement-camera');
    gate.resolve();
    await write;
    assert.equal(session.getLastErrorText(), undefined);
    assert.equal((mixin as any).lastWriteText, undefined);
});

test('current-connection camera write errors still appear in UI error/history', async t => {
    const { mixin, session, api } = await createTestMixin(t);
    api.failPreset = new VigiError('invalid argument', 'camera', { code: -64302 });
    await assert.rejects(mixin.putMixinSetting('savePreset', undefined), /failed/);
    assert.match(session.getLastErrorText() || '', /Save current position.*-64302/);
    assert.match((mixin as any).lastWriteText, /failed.*-64302/);
});

test('a genuine write transport failure still records history when its own recovery closes the client', async t => {
    const { mixin, session, api } = await createTestMixin(t);
    api.failPreset = new VigiError('camera went offline', 'transport');
    await assert.rejects(mixin.putMixinSetting('savePreset', undefined), /camera went offline/);
    assert.equal(session.getState(), 'error');
    assert.match(session.getLastErrorText() || '', /Save current position.*camera went offline/);
    assert.match((mixin as any).lastWriteText, /failed.*camera went offline/);
});
