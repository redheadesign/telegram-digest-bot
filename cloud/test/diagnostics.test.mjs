import test from 'node:test';
import assert from 'node:assert/strict';
import {deliveryProblem} from '../lib/queue.mjs';

test('delivery diagnostics never echo input or arbitrary error fields',()=>{
  const text='private test marker';
  assert.equal(deliveryProblem(new DOMException(text,'TimeoutError')),'timeout');
  assert.equal(deliveryProblem(new TypeError(text)),'transport');
  assert.equal(deliveryProblem(new SyntaxError(text)),'invalid_response');
  assert.equal(deliveryProblem({code:502,message:text}),'upstream_5xx');
  assert.equal(deliveryProblem({code:429,message:text}),'http_429');
  assert.equal(deliveryProblem({code:text,message:text}),'unconfirmed');
  assert.equal(deliveryProblem({code:123456,message:text}),'unconfirmed');
});
