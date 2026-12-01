import assert from 'node:assert/strict';
import test from 'node:test';
import { VigiError, describeVigiError, isVigiError } from '../src/vigi-error';

test('authLike covers auth kinds, HTTP statuses and the confirmed camera code', () => {
    assert.equal(new VigiError('x', 'auth').authLike, true);
    assert.equal(new VigiError('x', 'transport').authLike, false);
    assert.equal(new VigiError('x', 'camera', { code: -40401 }).authLike, true);
    // -40211/-52202 are unconfirmed guesses, not hardware-confirmed auth codes.
    assert.equal(new VigiError('x', 'camera', { code: -40211 }).authLike, false);
    assert.equal(new VigiError('x', 'camera', { code: -52202 }).authLike, false);
    assert.equal(new VigiError('x', 'camera', { code: -64302 }).authLike, false);
    assert.equal(new VigiError('x', 'camera', { status: 401 }).authLike, true);
    assert.equal(new VigiError('x', 'camera', { status: 403 }).authLike, true);
    assert.equal(new VigiError('x', 'camera', { status: 500 }).authLike, false);
});

test('unknown camera codes keep the raw numeric code in the description', () => {
    assert.equal(
        describeVigiError(new VigiError('Camera request failed (error_code -40211).', 'camera', { code: -40211 })),
        'Camera request failed (error_code -40211).',
    );
    assert.match(describeVigiError(new VigiError('raw', 'camera', { code: -64305 })), /motor is moving.*\(-64305\)/);
    assert.match(describeVigiError(new VigiError('raw', 'camera', { code: -64316 })), /The PTZ speed is outside the allowed bounds\. \(-64316\)/);
});

test('describeVigiError maps known camera codes and keeps other errors readable', () => {
    assert.equal(
        describeVigiError(new VigiError('raw camera message', 'camera', { code: -40106 })),
        'The camera reports that PTZ is not supported. (-40106)',
    );
    assert.equal(
        describeVigiError(new VigiError('raw camera message', 'camera', { code: -64302 })),
        'The camera rejected the PTZ value (invalid argument). (-64302)',
    );
    assert.equal(
        describeVigiError(new VigiError('raw camera message', 'camera', { code: -99999 })),
        'raw camera message',
    );
    assert.equal(describeVigiError(new Error('plain error')), 'plain error');
    assert.equal(describeVigiError('text'), 'text');
    assert.equal(describeVigiError(42), '42');
});

test('isVigiError recognizes only VigiError instances', () => {
    assert.equal(isVigiError(new VigiError('x', 'config')), true);
    assert.equal(isVigiError(new Error('x')), false);
    assert.equal(isVigiError('x'), false);
});
