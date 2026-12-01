import assert from 'node:assert/strict';
import test from 'node:test';
import fixture from './fixtures/c540w.json';
import { applyProfile } from '../src/ptz-controller';
import {
    clamp,
    decodeVigiName,
    formatFloat,
    parseCapability,
    parseDeviceInfo,
    parseParkConfig,
    parsePresets,
    parsePtzStatus,
    parseTours,
} from '../src/vigi-types';

const capability = parseCapability(fixture.capability);

test('C540-W capability is parsed as pan/tilt, no zoom', () => {
    assert.equal(capability.pan, true);
    assert.equal(capability.tilt, true);
    assert.equal(capability.zoom, false);
    assert.deepEqual(capability.panRange, [-1, 1]);
    assert.deepEqual(capability.tiltRange, [-1, 1]);
    assert.equal(capability.speedPanMax, 1);
    assert.equal(capability.speedTiltMax, 1);
    assert.equal(capability.absolute, true);
    assert.equal(capability.relative, true);
    assert.equal(capability.continuous, true);
    assert.equal(capability.presets, true);
    assert.equal(capability.presetMax, 300);
    assert.equal(capability.tours, true);
    assert.equal(capability.tourMax, 8);
    assert.equal(capability.tourSpotsMax, 8);
    assert.equal(capability.park, true);
    assert.deepEqual(capability.parkModes, ['preset', 'tour']);
    assert.deepEqual(capability.parkTimeRange, [5, 720]);
    assert.equal(capability.calibrate, true);
    assert.equal(capability.home, false);
    assert.equal(capability.homeMode, 'none');
    assert.equal(capability.scan, false);
    assert.equal(capability.pattern, false);
    assert.equal(capability.plan, false);
    assert.equal(capability.autoTracking, false);
    assert.equal(capability.manualTracking, false);
    assert.equal(capability.aperture, false);
    assert.equal(capability.focus, false);
});

test('preset names are decoded and sorted by id', () => {
    const presets = parsePresets(fixture.presets);
    assert.deepEqual(presets.map(preset => preset.id), ['1', '2', '3', '4', '5']);
    assert.deepEqual(presets.map(preset => preset.name), [
        'Alpha Point',
        'Bravo Point',
        'Charlie Point',
        'Delta Point',
        'Echo Point',
    ]);
    assert.equal(presets[0].positionPan, '0.500000');
    assert.equal(presets[0].positionTilt, '0.300000');
});

test('tour names are decoded', () => {
    const tours = parseTours(fixture.tours);
    assert.equal(tours.length, 1);
    assert.equal(tours[0].id, 1);
    assert.equal(tours[0].name, 'Patrol 1');
    assert.equal(tours[0].status, 'idle');
});

test('park configuration and status are parsed', () => {
    const park = parseParkConfig(fixture.park_config);
    assert.equal(park?.enabled, false);
    assert.equal(park?.parkTime, 600);
    assert.equal(park?.actionMode, 'tour');
    assert.equal(park?.actionId, 1);
    assert.equal(park?.type, 'id');

    const status = parsePtzStatus(fixture.status);
    assert.equal(status.positionPan, '0.250000');
    assert.equal(status.positionTilt, '0.200000');
    assert.equal(status.statusPan, 'idle');
    assert.equal(status.statusTilt, 'idle');
});

test('device model and firmware are decoded', () => {
    const info = parseDeviceInfo(fixture.device_info);
    assert.equal(info.model, 'VIGI C540-W');
    assert.equal(info.firmware, '2.2.3 Build 260624 Rel.34757n');
    assert.equal(info.name, 'VIGI C540-W 2.0');
    assert.equal(info.hardware, '2.0');
    assert.equal(info.manufacturer, 'TP-LINK');
});

test('C540-W profile removes unsupported features only', () => {
    const profile = applyProfile(capability, 'c540w');
    assert.equal(profile.pan, true);
    assert.equal(profile.tilt, true);
    assert.equal(profile.zoom, false);
    assert.equal(profile.presets, true);
    assert.equal(profile.tours, true);
    assert.equal(profile.park, true);
    assert.equal(profile.calibrate, true);
    assert.equal(profile.home, false);
    assert.equal(profile.scan, false);
    assert.equal(profile.pattern, false);
    assert.equal(profile.plan, false);
    assert.equal(profile.autoTracking, false);
    assert.equal(profile.manualTracking, false);
});

test('Pan/Tilt only profile removes presets, tours, park and calibration', () => {
    const profile = applyProfile(capability, 'pan-tilt');
    assert.equal(profile.pan, true);
    assert.equal(profile.tilt, true);
    assert.equal(profile.presets, false);
    assert.equal(profile.tours, false);
    assert.equal(profile.park, false);
    assert.equal(profile.calibrate, false);
    assert.equal(profile.zoom, false);
    assert.equal(profile.home, false);
});

test('Disabled profile removes every capability', () => {
    const profile = applyProfile(capability, 'disabled');
    assert.equal(profile.pan, false);
    assert.equal(profile.tilt, false);
    assert.equal(profile.zoom, false);
    assert.equal(profile.presets, false);
    assert.equal(profile.tours, false);
    assert.equal(profile.park, false);
    assert.equal(profile.calibrate, false);
    assert.equal(profile.absolute, false);
    assert.equal(profile.relative, false);
    assert.equal(profile.continuous, false);
});

test('Custom profile can only disable advertised features', () => {
    const profile = applyProfile(capability, 'custom', {
        presets: false,
        zoom: true,
        pan: false,
    });
    assert.equal(profile.pan, false);
    assert.equal(profile.tilt, true);
    assert.equal(profile.zoom, false); // C540-W has no zoom
    assert.equal(profile.presets, false);
    assert.equal(profile.tours, true);
});

test('Custom profile with every axis disabled hides dependent features', () => {
    const profile = applyProfile(capability, 'custom', {
        pan: false,
        tilt: false,
        zoom: false,
        presets: true,
        tours: true,
        park: true,
        calibration: true,
        home: true,
    });
    assert.equal(profile.pan, false);
    assert.equal(profile.tilt, false);
    assert.equal(profile.zoom, false);
    assert.equal(profile.absolute, false);
    assert.equal(profile.relative, false);
    assert.equal(profile.continuous, false);
    assert.equal(profile.presets, false);
    assert.equal(profile.tours, false);
    assert.equal(profile.park, false);
    assert.equal(profile.calibrate, false);
    assert.equal(profile.home, false);
});

test('name decoding, formatting and clamping', () => {
    assert.equal(decodeVigiName('Alpha%20Point'), 'Alpha Point');
    assert.equal(decodeVigiName('Patrol+1'), 'Patrol+1');
    assert.equal(decodeVigiName('Foxtrot%2B1'), 'Foxtrot+1');
    assert.equal(decodeVigiName('bad%'), 'bad%');
    assert.equal(formatFloat(-0.25), '-0.250000');
    assert.equal(clamp(2, -1, 1), 1);
    assert.equal(clamp(-2, -1, 1), -1);
});

test('capability parsing handles zoom-only cameras and movement-flag fallback', () => {
    const zoomOnly = parseCapability({
        position_zoom_range: ['1.000000', '10.000000'],
        absolute_move_supported: '1',
        relative_move_supported: 1,
        continuous_move_supported: true,
        speed_zoom_max: '4.000000',
    });
    assert.equal(zoomOnly.pan, false);
    assert.equal(zoomOnly.tilt, false);
    assert.equal(zoomOnly.zoom, true);
    assert.deepEqual(zoomOnly.zoomRange, [1, 10]);
    assert.equal(zoomOnly.speedZoomMax, 4);

    // No ranges at all: movement support flags mean pan/tilt, not zoom.
    const flagsOnly = parseCapability({
        absolute_move_supported: '1',
        preset_supported: '1',
        preset_number_max: '12',
    });
    assert.equal(flagsOnly.pan, true);
    assert.equal(flagsOnly.tilt, true);
    assert.equal(flagsOnly.zoom, false);
    assert.equal(flagsOnly.presets, true);
    assert.equal(flagsOnly.presetMax, 12);
    assert.equal(flagsOnly.tours, false);
    assert.deepEqual(flagsOnly.panRange, [-1, 1]);
});

test('capability parsing normalizes booleans, strings and malformed values', () => {
    const parsed = parseCapability({
        position_pan_range: ['bad', '1'],
        position_tilt_range: ['-2', '2'],
        preset_supported: 'on',
        tour_supported: 1,
        park_supported: 'yes',
        calibrate_supported: '0',
        home_position_mode: 'preset',
        park_support_mode_list: 'preset',
        tour_recurring_times_range: [2, 9],
        speed_pan_max: '2.500000',
        speed_tilt_max: '-1',
    });
    assert.deepEqual(parsed.panRange, [-1, 1]);
    assert.deepEqual(parsed.tiltRange, [-2, 2]);
    assert.equal(parsed.presets, true);
    assert.equal(parsed.tours, true);
    assert.equal(parsed.park, true);
    assert.equal(parsed.calibrate, false);
    assert.equal(parsed.home, true);
    assert.equal(parsed.homeMode, 'preset');
    assert.deepEqual(parsed.parkModes, ['preset']);
    assert.deepEqual(parsed.tourTimesRange, [2, 9]);
    assert.equal(parsed.speedPanMax, 2.5);
    assert.equal(parsed.speedTiltMax, 0);
    assert.equal(parsed.presetMax, 0);
});

test('preset parsing handles nested, single-value and duplicate shapes', () => {
    const nested = parsePresets({
        preset: {
            id: ['2', '1'],
            name: ['Second', 'First'],
            read_only: ['1', '0'],
        },
    });
    assert.deepEqual(nested.map(preset => preset.id), ['1', '2']);
    assert.deepEqual(nested.map(preset => preset.name), ['First', 'Second']);
    assert.equal(nested[1].readOnly, true);

    const single = parsePresets({ id: 4, name: 'Only' });
    assert.deepEqual(single.map(preset => preset.name), ['Only']);

    const unnamed = parsePresets({ id: [7] });
    assert.equal(unnamed[0].name, 'Preset 7');

    // A later duplicate replaces the earlier entry and unknown ids sort after numeric ids.
    const duplicates = parsePresets({ id: ['1', '1', 'door'], name: ['Old', 'New', 'Door'] });
    assert.deepEqual(duplicates.map(preset => preset.id), ['1', 'door']);
    assert.equal(duplicates[0].name, 'New');

    assert.deepEqual(parsePresets({}), []);
    assert.deepEqual(parsePresets(null), []);
});

test('tour parsing handles keyed, array and index-based shapes', () => {
    const keyed = parseTours({
        tour: {
            tour_3: { index: '2', name: 'Night', recurring_times: '4', recurring_duration: '60000' },
            tour_1: { index: '0', name: 'Day', status: 'running' },
        },
    });
    assert.deepEqual(keyed.map(tour => tour.id), [1, 3]);
    assert.equal(keyed[1].name, 'Night');
    assert.equal(keyed[1].recurringTimes, 4);
    assert.equal(keyed[1].recurringDuration, 60000);
    assert.equal(keyed[0].status, 'running');

    const array = parseTours({
        tours: [
            { index: 0, name: 'First' },
            { index: 1, name: 'Second' },
            { index: 2 },
        ],
    });
    assert.deepEqual(array.map(tour => tour.id), [1, 2, 3]);
    assert.equal(array[2].name, 'Tour 3');

    assert.deepEqual(parseTours(null), []);
    assert.deepEqual(parseTours({ tour: [] }), []);
});

test('bare tour arrays support explicit ids, index fallbacks, and keyed entries', () => {
    for (const entries of [
        [{ id: 1, name: 'First', index: 0 }],
        [{ index: 0, name: 'First' }, { index: 2, name: 'Third' }],
        [{ tour_1: { name: 'First', index: 0 } }],
    ]) {
        assert.deepEqual(parseTours(entries), parseTours({ tour: entries }));
        assert.ok(parseTours(entries).length > 0);
        assert.equal(parseTours(entries)[0].index, 0);
    }
    assert.deepEqual(parseTours([]), []);
});

test('park and status parsing accept wrapped and direct shapes', () => {
    assert.equal(parseParkConfig({}), undefined);
    assert.equal(parseParkConfig({ park_config: {} }), undefined);
    assert.equal(parseParkConfig({ park_config: null }), undefined);
    assert.equal(parseParkConfig({ park_config: 'invalid' }), undefined);
    assert.deepEqual(
        {
            enabled: parseParkConfig({ enabled: 'on', park_time: 5, action_mode: 'preset', action_id: 2 })?.enabled,
            parkTime: parseParkConfig({ enabled: 'on', park_time: 5, action_mode: 'preset', action_id: 2 })?.parkTime,
            actionMode: parseParkConfig({ enabled: 'on', park_time: 5, action_mode: 'preset', action_id: 2 })?.actionMode,
            actionId: parseParkConfig({ enabled: 'on', park_time: 5, action_mode: 'preset', action_id: 2 })?.actionId,
            type: parseParkConfig({ enabled: 'on', park_time: 5, action_mode: 'preset', action_id: 2 })?.type,
        },
        { enabled: true, parkTime: 5, actionMode: 'preset', actionId: 2, type: 'id' },
    );

    const wrapped = parsePtzStatus({ status: { position_pan: '0.1', status_pan: 'moving' } });
    assert.equal(wrapped.positionPan, '0.1');
    assert.equal(wrapped.statusPan, 'moving');
    assert.equal(wrapped.positionTilt, undefined);
    assert.deepEqual(parsePtzStatus({}), {
        positionPan: undefined,
        positionTilt: undefined,
        positionZoom: undefined,
        statusPan: undefined,
        statusTilt: undefined,
        statusZoom: undefined,
    });
});

test('a park configuration requires every schema field', () => {
    // A full PTZ config object is not a park configuration.
    assert.equal(parseParkConfig({
        capability: { park_supported: '1' },
        basic_config: { speed_pan_default: '1.000000' },
    }), undefined);
    // A partial wrapper must stay unread instead of becoming defaults.
    assert.equal(parseParkConfig({ park_config: { enabled: '1' } }), undefined);
    assert.equal(parseParkConfig({ park_config: { action_mode: 'preset' } }), undefined);
    assert.equal(parseParkConfig({
        park_config: { enabled: '1', park_time: '30', action_mode: 'preset' },
    }), undefined);
    assert.equal(parseParkConfig({
        park_config: { enabled: '1', park_time: '30', action_id: '1' },
    }), undefined);
    // Present but malformed numeric fields are unread, not zero defaults.
    assert.equal(parseParkConfig({
        park_config: { enabled: '1', park_time: 'bad', action_mode: 'preset', action_id: '1' },
    }), undefined);
    assert.equal(parseParkConfig({
        park_config: { enabled: '1', park_time: '30', action_mode: 'preset', action_id: 'bad' },
    }), undefined);

    const complete = parseParkConfig({
        park_config: {
            enabled: '0',
            park_time: '600',
            action_mode: 'tour',
            action_id: '1',
            type: 'index',
        },
    });
    assert.equal(complete?.enabled, false);
    assert.equal(complete?.parkTime, 600);
    assert.equal(complete?.actionMode, 'tour');
    assert.equal(complete?.actionId, 1);
    assert.equal(complete?.type, 'index');
});

test('device info parsing accepts basic_info, device_info and flat shapes', () => {
    const nested = parseDeviceInfo({
        device_info: {
            basic_info: {
                device_model: 'VIGI%20C340-W',
                sw_version: '1.0',
            },
        },
    });
    assert.equal(nested.model, 'VIGI C340-W');
    assert.equal(nested.firmware, '1.0');

    const deviceInfo = parseDeviceInfo({
        device_info: { device_model: 'VIGI%20C540-W', device_alias: 'Test%20Camera' },
    });
    assert.equal(deviceInfo.model, 'VIGI C540-W');
    assert.equal(deviceInfo.name, 'Test Camera');

    const flat = parseDeviceInfo({ device_model: 'X', sw_version: 'Y', manufacturer_name: 'TP-LINK' });
    assert.equal(flat.model, 'X');
    assert.equal(flat.firmware, 'Y');
    assert.equal(flat.manufacturer, 'TP-LINK');
});

test('clamp handles NaN and inverted ranges', () => {
    assert.equal(clamp(Number.NaN, -1, 1), -1);
    assert.equal(clamp(0.5, 2, 1), 2);
    assert.equal(clamp(Number.POSITIVE_INFINITY, 0, 1), 0);
});

test('malformed pan/tilt ranges do not advertise pan or tilt', () => {
    const malformed = parseCapability({
        position_pan_range: [],
        position_tilt_range: 'bad',
        position_zoom_range: ['1.000000', '10.000000'],
        absolute_move_supported: '1',
        relative_move_supported: '1',
        continuous_move_supported: '1',
    });
    assert.equal(malformed.pan, false);
    assert.equal(malformed.tilt, false);
    assert.equal(malformed.zoom, true);

    // Without a zoom range, a present-but-malformed pan/tilt range must still
    // not fall back to the movement flags.
    const flags = parseCapability({
        position_pan_range: [],
        position_tilt_range: 'bad',
        absolute_move_supported: '1',
    });
    assert.equal(flags.pan, false);
    assert.equal(flags.tilt, false);
});

test('empty status position strings are reported as unavailable', () => {
    const status = parsePtzStatus({ position_pan: '', position_tilt: '  ', position_zoom: '1.5', status_pan: 'idle' });
    assert.equal(status.positionPan, undefined);
    assert.equal(status.positionTilt, undefined);
    assert.equal(status.positionZoom, '1.5');
    assert.equal(status.statusPan, 'idle');
});

test('a flat ptz status wrapper is unwrapped by the parser', () => {
    const status = parsePtzStatus({ ptz: { position_pan: '0.1', position_tilt: '0.2', status_pan: 'moving' } });
    assert.equal(status.positionPan, '0.1');
    assert.equal(status.positionTilt, '0.2');
    assert.equal(status.statusPan, 'moving');
});
