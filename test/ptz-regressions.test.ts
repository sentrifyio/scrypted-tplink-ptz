import test, { describe } from 'node:test';
import assert from 'node:assert/strict';
import * as crypto from 'node:crypto';
import * as fs from 'node:fs';
import { ServerResponse } from 'node:http';
import * as https from 'node:https';
import * as net from 'node:net';
import * as path from 'node:path';
import { PtzController, VigiPtzApi } from '../src/ptz-controller';
import { PtzSession } from '../src/ptz-session';
import { buildLoginRequest, selectEncryptType } from '../src/vigi-auth';
import { VigiHttpApi } from '../src/vigi-http-api';
import { VigiError } from '../src/vigi-error';
import { parsePresets, parseTours } from '../src/vigi-types';

const fixtureKey = fs.readFileSync(path.join(__dirname, 'fixtures', 'test-key.pem'), 'utf8');
const fixtureCert = fs.readFileSync(path.join(__dirname, 'fixtures', 'test-cert.pem'), 'utf8');

function createMockApi(overrides: Partial<VigiPtzApi> = {}): {
    api: VigiPtzApi;
    calls: {
        absolute: any[];
        relative: any[];
        continuous: any[];
        stop: number;
        quickPark: number;
        calibrate: number;
        tourOps: Array<{ id: number; action: string }>;
        events: string[];
    };
} {
    const calls = {
        absolute: [] as any[],
        relative: [] as any[],
        continuous: [] as any[],
        stop: 0,
        quickPark: 0,
        calibrate: 0,
        tourOps: [] as Array<{ id: number; action: string }>,
        events: [] as string[],
    };

    const baseCapability = {
        position_pan_range: [-1, 1],
        position_tilt_range: [-1, 1],
        position_zoom_range: [0, 1],
        speed_pan_max: 1,
        speed_tilt_max: 1,
        speed_zoom_max: 1,
        absolute_move_supported: 1,
        relative_move_supported: 1,
        continuous_move_supported: 1,
        preset_supported: 1,
        preset_number_max: 300,
        tour_supported: 1,
        tour_number_max: 8,
        park_supported: 1,
        park_support_mode_list: ['preset', 'tour'],
        calibrate_supported: 1,
        home_position_mode: 'normal',
    };

    const api: VigiPtzApi = {
        async getPtzConfig() {
            return { capability: baseCapability };
        },
        async getParkConfig() {
            return { enabled: '0', park_time: '30', action_mode: 'preset', action_id: '1' };
        },
        async getPresets() {
            return [{ id: '1', name: 'Existing', readOnly: false }];
        },
        async getTours() {
            return { tour: { tour_1: { name: 'Patrol', index: 0 } } };
        },
        async getPtzStatus() {
            return { position_pan: '0.000000', position_tilt: '0.000000', position_zoom: '0.000000' };
        },
        async getDeviceInfo() {
            return { device_model: 'VIGI-TEST', sw_version: '1.0.0' };
        },
        async absoluteMove(move) {
            calls.events.push('absoluteMove');
            calls.absolute.push(move);
        },
        async relativeMove(move) {
            calls.events.push('relativeMove');
            calls.relative.push(move);
        },
        async continuousMove(move) {
            calls.events.push('continuousMove');
            calls.continuous.push(move);
        },
        async stop() {
            calls.events.push('stop');
            calls.stop++;
        },
        async gotoHome() {
            calls.events.push('gotoHome');
        },
        async gotoPreset() {
            calls.events.push('gotoPreset');
        },
        async setPreset() {
            calls.events.push('setPreset');
        },
        async removePreset() {
            calls.events.push('removePreset');
        },
        async operateTour(id, action) {
            calls.events.push(`operateTour:${action}`);
            calls.tourOps.push({ id, action });
        },
        async modifyTour() {
            calls.events.push('modifyTour');
        },
        async setParkConfig() {
            calls.events.push('setParkConfig');
        },
        async quickPark() {
            calls.events.push('quickPark');
            calls.quickPark++;
        },
        async calibrate() {
            calls.events.push('calibrate');
            calls.calibrate++;
        },
        ...overrides,
    };

    return { api, calls };
}

function createMemorySession(api: VigiPtzApi) {
    const store = new Map<string, string>();
    return new PtzSession({
        storage: {
            getItem: key => store.get(key),
            setItem: (key, value) => { store.set(key, value); },
            removeItem: key => { store.delete(key); },
        },
        getConnection: async () => ({
            host: '127.0.0.1',
            port: 443,
            username: 'admin',
            password: 'secret',
            channel: 0,
        }),
        getControllerOptions: () => ({
            profile: 'auto',
            toggles: {},
            defaultSpeed: 0.5,
            continuousTimeoutMs: 2000,
            stopGraceMs: 100,
            invertPan: false,
            invertTilt: false,
        }),
        createClient: () => Object.assign(api, { close() {} }),
        console: { log() {}, warn() {}, error() {} },
    });
}

describe('Negative zoom in Relative and Continuous modes', () => {
    test('forwards negative zoom in Relative and Continuous movements (with and without speed.zoom) and stops on zoom 0', async () => {
        const { api, calls } = createMockApi();
        const controller = new PtzController({ api });
        await controller.detect();

        await controller.command({ movement: 'Relative', zoom: -0.25 });
        assert.equal(calls.relative.length, 1);
        assert.equal(calls.relative[0].zoom, -0.25);

        await controller.command({ movement: 'Continuous', zoom: -0.5 });
        assert.equal(calls.continuous.length, 1);
        assert.equal(calls.continuous[0].zoom, -0.5);

        await controller.command({ movement: 'Continuous', zoom: -0.5, speed: { zoom: 0.4 } });
        assert.equal(calls.continuous.length, 2);
        assert.ok(Math.abs(calls.continuous[1].zoom - (-0.2)) < 1e-6);

        await controller.command({ movement: 'Continuous', zoom: 0 });
        assert.equal(calls.stop, 1);
        controller.dispose();
    });
});

describe('Absolute pan/tilt range scaling', () => {
    test('maps [-1, 1] inputs across [-1, 1], [-180, 180], and [0, 1] ranges, applies inversion, and holds omitted axes', async () => {
        // 1. Default [-1, 1] range
        const unit = createMockApi();
        const unitCtrl = new PtzController({ api: unit.api });
        await unitCtrl.detect();
        await unitCtrl.command({ movement: 'Absolute', pan: -0.5, tilt: 0.75 });
        assert.equal(unit.calls.absolute[0].pan, -0.5);
        assert.equal(unit.calls.absolute[0].tilt, 0.75);
        unitCtrl.dispose();

        // 2. Degree range [-180, 180] and [-90, 90] with omitted tilt hold
        const deg = createMockApi({
            async getPtzConfig() {
                return {
                    capability: {
                        position_pan_range: [-180, 180],
                        position_tilt_range: [-90, 90],
                        absolute_move_supported: 1,
                        relative_move_supported: 1,
                    },
                };
            },
            async getPtzStatus() {
                return { position_pan: '0.000000', position_tilt: '45.000000' };
            },
        });
        const degCtrl = new PtzController({ api: deg.api });
        await degCtrl.detect();

        await degCtrl.command({ movement: 'Absolute', pan: 1, tilt: -0.5 });
        assert.equal(deg.calls.absolute[0].pan, 180);
        assert.equal(deg.calls.absolute[0].tilt, -45);

        await degCtrl.command({ movement: 'Absolute', pan: -0.5 });
        assert.equal(deg.calls.absolute[1].pan, -90);
        assert.equal(deg.calls.absolute[1].tilt, 45);
        degCtrl.dispose();

        // 3. Asymmetric [0, 1] and [0, 100] ranges with invertPan and invertTilt
        const asym = createMockApi({
            async getPtzConfig() {
                return {
                    capability: {
                        position_pan_range: [0, 1],
                        position_tilt_range: [0, 100],
                        absolute_move_supported: 1,
                    },
                };
            },
        });
        const asymCtrl = new PtzController({ api: asym.api, invertPan: true, invertTilt: true });
        await asymCtrl.detect();
        await asymCtrl.command({ movement: 'Absolute', pan: -1, tilt: 0.5 });
        assert.equal(asym.calls.absolute[0].pan, 1);
        assert.equal(asym.calls.absolute[0].tilt, 25);
        asymCtrl.dispose();
    });
});

describe('encrypt_type negotiation', () => {
    test('prefers encrypt_type 2 across formats and rejects empty or unsupported methods', () => {
        assert.equal(selectEncryptType({ encrypt_type: ['2', '3'] }), '2');
        assert.equal(selectEncryptType({ encrypt_type: ['1', '2'] }), '2');
        assert.equal(selectEncryptType({ encrypt_type: [' 2 '] }), '2');
        assert.equal(selectEncryptType({ encrypt_type: ['02'] }), '2');
        assert.equal(selectEncryptType({ encrypt_type: ['2.0'] }), '2');
        assert.equal(selectEncryptType({ encrypt_type: [''] }), undefined);
        assert.equal(selectEncryptType({ encrypt_type: [] }), undefined);
        assert.equal(selectEncryptType({ encrypt_type: ['1'] }), '1');

        const { publicKey } = crypto.generateKeyPairSync('rsa', { modulusLength: 1024 });
        const pem = publicKey.export({ type: 'spki', format: 'pem' }) as string;

        const req = buildLoginRequest({ encrypt_type: ['2', '3'], key: pem, nonce: 'abc' }, 'admin', 'secret');
        assert.equal(req.body.login.encrypt_type, '2');

        assert.throws(
            () => buildLoginRequest({ encrypt_type: ['3'], key: pem, nonce: 'abc' }, 'admin', 'secret'),
            /encrypt_type 2/,
        );
        assert.throws(
            () => buildLoginRequest({ encrypt_type: ['1'], key: pem, nonce: 'abc' }, 'admin', 'secret'),
            /encrypt_type 2/,
        );
    });
});

describe('Preset pagination, fallback, and object-array parsing', () => {
    test('handles sparse pagination, explicit empty lists, missing/null fallbacks, page-end errors, and error fallbacks/rethrows', async () => {
        // 1. Sparse presets: primary returns {}, page 1 has 1..10, page 2 has 50
        const sparseApi = new VigiHttpApi({ host: '127.0.0.1', password: 'secret' });
        (sparseApi as any).stok = 'token';
        (sparseApi as any).callOnce = async (method: string, _comm: string, payload: any) => {
            if (method === 'get')
                return { error_code: 0, preset: {} };
            const startId = payload.get_preset.start_id;
            if (startId === 1) {
                return {
                    error_code: 0,
                    preset: {
                        id: Array.from({ length: 10 }, (_, i) => String(i + 1)),
                        name: Array.from({ length: 10 }, (_, i) => `P${i + 1}`),
                    },
                };
            }
            if (startId === 33)
                return { error_code: 0, preset: { id: ['50'], name: ['Foxtrot Point'] } };
            return { error_code: 0, preset: { id: [], name: [] } };
        };
        const sparsePresets = await sparseApi.getPresets(300);
        assert.equal(sparsePresets.length, 11);
        assert.equal(sparsePresets[10].id, '50');
        assert.equal(sparsePresets[10].name, 'Foxtrot Point');
        sparseApi.close();

        // 2. Explicit 0 presets ({ id: [], name: [] }) does not trigger do/get_preset
        const emptyApi = new VigiHttpApi({ host: '127.0.0.1', password: 'secret' });
        (emptyApi as any).stok = 'token';
        let doCalls = 0;
        (emptyApi as any).callOnce = async (method: string) => {
            if (method === 'get')
                return { error_code: 0, preset: { id: [], name: [] } };
            doCalls++;
            return { error_code: -40101 };
        };
        assert.deepEqual(await emptyApi.getPresets(300), []);
        assert.equal(doCalls, 0);
        emptyApi.close();

        // 2b. An empty array is also an explicit zero-preset payload
        const emptyArrayApi = new VigiHttpApi({ host: '127.0.0.1', password: 'secret' });
        (emptyArrayApi as any).stok = 'token';
        let emptyArrayDoCalls = 0;
        (emptyArrayApi as any).callOnce = async (method: string) => {
            if (method === 'get')
                return { error_code: 0, preset: [] };
            emptyArrayDoCalls++;
            return { error_code: -40101 };
        };
        assert.deepEqual(await emptyArrayApi.getPresets(300), []);
        assert.equal(emptyArrayDoCalls, 0);
        emptyArrayApi.close();

        // 3. Missing/null preset container falls back to do/get_preset
        const nullApi = new VigiHttpApi({ host: '127.0.0.1', password: 'secret' });
        (nullApi as any).stok = 'token';
        (nullApi as any).callOnce = async (method: string, _comm: string, payload: any) => {
            if (method === 'get')
                return { error_code: 0, preset: null };
            if (payload.get_preset.start_id === 1)
                return { error_code: 0, preset: { id: ['2'], name: ['Porch'] } };
            return { error_code: 0, preset: { id: [], name: [] } };
        };
        const nullFallback = await nullApi.getPresets(300);
        assert.equal(nullFallback.length, 1);
        assert.equal(nullFallback[0].id, '2');
        nullApi.close();

        // 4. Camera error on primary get falls back; non-camera and auth errors rethrow
        const camErrApi = new VigiHttpApi({ host: '127.0.0.1', password: 'secret' });
        (camErrApi as any).stok = 'token';
        (camErrApi as any).callOnce = async (method: string, _comm: string, payload: any) => {
            if (method === 'get')
                throw new VigiError('Unsupported', 'camera', { code: -40101 });
            if (payload.get_preset.start_id === 1)
                return { error_code: 0, preset: { id: ['1'], name: ['Home'] } };
            return { error_code: 0, preset: { id: [], name: [] } };
        };
        assert.equal((await camErrApi.getPresets(300))[0].id, '1');
        camErrApi.close();

        const authErrApi = new VigiHttpApi({ host: '127.0.0.1', password: 'secret' });
        (authErrApi as any).stok = 'token';
        (authErrApi as any).call = async () => {
            throw new VigiError('Rejected', 'camera', { code: -40401 });
        };
        await assert.rejects(() => authErrApi.getPresets(300), (e: unknown) => e instanceof VigiError && e.code === -40401);
        authErrApi.close();

        const protoErrApi = new VigiHttpApi({ host: '127.0.0.1', password: 'secret' });
        (protoErrApi as any).stok = 'token';
        (protoErrApi as any).call = async () => {
            throw new VigiError('Bad JSON', 'protocol');
        };
        await assert.rejects(() => protoErrApi.getPresets(300), (e: unknown) => e instanceof VigiError && e.kind === 'protocol');
        protoErrApi.close();

        // 5. A later-page camera error preserves display data, not completeness
        const pageErrApi = new VigiHttpApi({ host: '127.0.0.1', password: 'secret' });
        (pageErrApi as any).stok = 'token';
        (pageErrApi as any).callOnce = async (method: string, _comm: string, payload: any) => {
            if (method === 'get')
                return { error_code: 0, preset: {} };
            if (payload.get_preset.start_id === 1)
                return { error_code: 0, preset: { id: ['1'], name: ['Home'] } };
            throw new VigiError('Out of range', 'camera', { code: -40101 });
        };
        const pageErrPresets = await pageErrApi.getPresets(300);
        assert.equal(pageErrPresets.length, 1);
        assert.equal(pageErrPresets[0].id, '1');
        assert.equal(pageErrPresets.complete, false);
        pageErrApi.close();

        // 6. A first-page camera error still rejects
        const firstPageErrApi = new VigiHttpApi({ host: '127.0.0.1', password: 'secret' });
        (firstPageErrApi as any).stok = 'token';
        (firstPageErrApi as any).callOnce = async (method: string) => {
            if (method === 'get')
                return { error_code: 0, preset: {} };
            throw new VigiError('Out of range', 'camera', { code: -40101 });
        };
        await assert.rejects(() => firstPageErrApi.getPresets(300), /Out of range/);
        firstPageErrApi.close();

        // 7. Object-array payload through getPresets
        const objectArrayApi = new VigiHttpApi({ host: '127.0.0.1', password: 'secret' });
        (objectArrayApi as any).stok = 'token';
        (objectArrayApi as any).callOnce = async (method: string) => {
            if (method === 'get')
                return { error_code: 0, preset: [{ id: 7, name: 'Charlie Point' }] };
            throw new Error('unexpected paged read');
        };
        const objectArrayPresets = await objectArrayApi.getPresets(300);
        assert.equal(objectArrayPresets.length, 1);
        assert.equal(objectArrayPresets[0].id, '7');
        objectArrayApi.close();
    });

    test('parses object-array preset payloads (bare and wrapped, id and preset_id, read_only, positions, dedup, sort)', () => {
        const bare = parsePresets([
            { id: 10, name: 'Garage', read_only: '0', position_pan: '0.500000' },
            { preset_id: '7', name: 'Charlie Point', read_only: true },
            { id: 10, name: 'Garage Updated', read_only: '1' },
        ]);
        assert.deepEqual(bare, [
            {
                id: '7',
                name: 'Charlie Point',
                readOnly: true,
                positionPan: undefined,
                positionTilt: undefined,
                positionZoom: undefined,
            },
            {
                id: '10',
                name: 'Garage Updated',
                readOnly: true,
                positionPan: undefined,
                positionTilt: undefined,
                positionZoom: undefined,
            },
        ]);

        const wrapped = parsePresets({
            preset: [
                { preset_id: 2, name: 'Yard', read_only: false, position_pan: '0.1', position_tilt: '-0.2', position_zoom: '0.0' },
            ],
        });
        assert.deepEqual(wrapped, [
            {
                id: '2',
                name: 'Yard',
                readOnly: false,
                positionPan: '0.1',
                positionTilt: '-0.2',
                positionZoom: '0.0',
            },
        ]);

        const emptyId = parsePresets([{ id: '', preset_id: 12, name: 'Fallback' }]);
        assert.equal(emptyId.length, 1);
        assert.equal(emptyId[0].id, '12');
    });
});

describe('Queue ordering, immediate safety stops, and invalidation guards', () => {
    test('serializes writes while immediate safety stops cancel older queued movements', async () => {
        let releaseMove!: () => void;
        const moveGate = new Promise<void>(resolve => {
            releaseMove = resolve;
        });

        const { api, calls } = createMockApi({
            async relativeMove(move) {
                calls.events.push('relativeMove:start');
                await moveGate;
                calls.events.push('relativeMove:end');
                calls.relative.push(move);
            },
        });
        const controller = new PtzController({ api, continuousTimeoutMs: 5000 });
        await controller.detect();

        await controller.command({ movement: 'Continuous', pan: 0.5 });
        const pendingMove = controller.command({ movement: 'Relative', pan: 0.25 });
        await new Promise(resolve => setImmediate(resolve));

        const pendingSavePreset = controller.savePreset('NewPreset', 2);
        const pendingRenamePreset = controller.renamePreset('1', 'Renamed');
        const pendingDeletePreset = controller.deletePreset('1');
        const pendingModifyTour = controller.modifyTour(1, 'Patrol2');
        const pendingSavePark = controller.savePark({
            enabled: true,
            parkTime: 30,
            actionMode: 'preset',
            actionId: 1,
            type: 'id',
        });
        const pendingTourStart = controller.operateTour(1, 'start');
        const pendingPark = controller.quickPark();
        const pendingCalibrate = controller.calibrate();
        const results = Promise.allSettled([
            pendingMove,
            pendingSavePreset,
            pendingRenamePreset,
            pendingDeletePreset,
            pendingModifyTour,
            pendingSavePark,
            pendingTourStart,
            pendingPark,
            pendingCalibrate,
        ]);

        // None of the queued actions may run while relativeMove is gated
        assert.equal(calls.quickPark, 0);
        assert.equal(calls.calibrate, 0);
        assert.equal(calls.tourOps.length, 0);

        // Safety stops execute immediately without waiting on the gated move
        await controller.operateTour(1, 'stop');
        await controller.operateTour(1, 'pause');
        await controller.forceStop();
        assert.deepEqual(calls.tourOps, [
            { id: 1, action: 'stop' },
            { id: 1, action: 'pause' },
        ]);
        assert.equal(calls.stop, 1);

        releaseMove();
        const settled = await results;
        assert.deepEqual(settled.map(result => result.status), [
            'rejected', 'fulfilled', 'fulfilled', 'fulfilled', 'fulfilled',
            'fulfilled', 'rejected', 'rejected', 'rejected',
        ]);

        assert.deepEqual(calls.events, [
            'continuousMove',
            'relativeMove:start',
            'operateTour:stop',
            'operateTour:pause',
            'stop',
            'relativeMove:end',
            'setPreset',
            'setPreset',
            'removePreset',
            'modifyTour',
            'setParkConfig',
        ]);

        // Disposing rejects subsequent queued writes
        controller.dispose();
        await assert.rejects(() => controller.savePreset('AfterDispose', 3), /disposed/i);
        await assert.rejects(() => controller.quickPark(), /disposed/i);
        await assert.rejects(() => controller.calibrate(), /disposed/i);
    });

    test('rejects queued withController write on connection invalidation and preserves cleared lastErrorText across resets', async () => {
        let releaseMove!: () => void;
        const moveGate = new Promise<void>(resolve => {
            releaseMove = resolve;
        });
        let setPresetCalled = false;
        const { api } = createMockApi({
            async relativeMove() {
                await moveGate;
            },
            async setPreset() {
                setPresetCalled = true;
            },
        });

        const session = createMemorySession(api);
        await session.detect(true);

        const move = assert.rejects(session.command({ movement: 'Relative', pan: 0.1 }), /connection changed/);
        await new Promise(resolve => setImmediate(resolve));

        const queuedWrite = session.withController((controller, guard) => controller.savePreset('Blocked', 2, guard));

        // Simulate an HTTP timeout change (scheduleClientReset without invalidateConnectionScope)
        session.scheduleClientReset(5000);
        releaseMove();

        await move;
        await assert.rejects(() => queuedWrite, /connection changed/i);
        assert.equal(setPresetCalled, false);
        assert.equal(session.getLastErrorText(), undefined);
        await session.dispose();
    });
});

describe('TLS handshake timeout deferral and close-during-backoff', () => {
    test('allows handshake beyond readTimeoutMs when readTimeoutMs < connectTimeoutMs', async () => {
        const sockets: net.Socket[] = [];
        const tcpServer = net.createServer(socket => {
            sockets.push(socket);
        });
        await new Promise<void>(resolve => tcpServer.listen(0, '127.0.0.1', resolve));
        const port = (tcpServer.address() as net.AddressInfo).port;

        // Both values are >= 1000 ms (the VigiHttpApi minimum clamp)
        const api = new VigiHttpApi({
            host: '127.0.0.1',
            port,
            password: 'secret',
            connectTimeoutMs: 2000,
            readTimeoutMs: 1000,
            requestRetries: 0,
        });
        (api as any).stok = 'token';

        const start = Date.now();
        await assert.rejects(
            () => api.getDeviceInfo(),
            (err: unknown) => err instanceof VigiError && /Could not connect/.test(err.message),
        );
        const elapsed = Date.now() - start;
        assert.ok(elapsed >= 1900, `Expected connectTimeoutMs (2000ms) to win over readTimeoutMs (1000ms), took ${elapsed}ms`);

        api.close();
        for (const s of sockets)
            s.destroy();
        await new Promise<void>(resolve => tcpServer.close(() => resolve()));
    });

    test('times out when server stalls response headers or keeps socket active while stalling body', async () => {
        let mode: 'stall-headers' | 'stall-body' = 'stall-headers';
        const openResponses: ServerResponse[] = [];
        const intervals: NodeJS.Timeout[] = [];

        const httpsServer = https.createServer({ key: fixtureKey, cert: fixtureCert }, (_req, res) => {
            res.on('error', () => {
                // The client destroys the socket after its timeout.
            });
            openResponses.push(res);
            if (mode === 'stall-body') {
                res.writeHead(200, { 'Content-Type': 'application/json' });
                res.write('{"error_code":');
                // Drip whitespace every 100 ms so the socket inactivity timer
                // resets while the total-body read timer fires.
                const drip = setInterval(() => {
                    if (!res.writableEnded && !res.destroyed)
                        res.write(' ');
                }, 100);
                drip.unref();
                intervals.push(drip);
            }
        });
        await new Promise<void>(resolve => httpsServer.listen(0, '127.0.0.1', resolve));
        const port = (httpsServer.address() as net.AddressInfo).port;

        const api = new VigiHttpApi({
            host: '127.0.0.1',
            port,
            password: 'secret',
            connectTimeoutMs: 2000,
            readTimeoutMs: 1000,
            requestRetries: 0,
        });
        (api as any).stok = 'token';

        await assert.rejects(
            () => api.getDeviceInfo(),
            (err: unknown) => err instanceof VigiError && /stopped responding/.test(err.message),
        );

        mode = 'stall-body';
        await assert.rejects(
            () => api.getDeviceInfo(),
            (err: unknown) => err instanceof VigiError && /did not finish responding/.test(err.message),
        );

        api.close();
        for (const interval of intervals)
            clearInterval(interval);
        for (const res of openResponses)
            res.socket?.destroy();
        await new Promise<void>(resolve => httpsServer.close(() => resolve()));
    });

    test('aborts promptly when close() is called during retry backoff', async () => {
        const api = new VigiHttpApi({
            host: '127.0.0.1',
            port: 1,
            password: 'secret',
            requestRetries: 3,
            retryDelayMs: 2000,
        });
        (api as any).stok = 'token';

        const start = Date.now();
        const promise = api.getDeviceInfo();
        setTimeout(() => api.close(), 40);

        await assert.rejects(() => promise, /closed/i);
        const elapsed = Date.now() - start;
        assert.ok(elapsed < 300, `Expected close() to abort retry backoff promptly, took ${elapsed}ms`);
    });
});

describe('Parser edge cases', () => {
    test('preserves zero-based tour index: 0 in parseTours', () => {
        const tours = parseTours({
            tour: {
                tour_1: { name: 'Perimeter', index: 0, recurring_times: 2, recurring_duration: 36000 },
            },
        });
        assert.equal(tours.length, 1);
        assert.equal(tours[0].id, 1);
        assert.equal(tours[0].index, 0);
    });
});
