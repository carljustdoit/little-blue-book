import { strict as assert } from 'node:assert';
import {
  BROWSER_ACTION_LEVELS,
  buildBrowserPolicyDecision,
  classifyCdpMethod,
} from '../src/background/browserPolicy.js';

const { OBSERVE, STATE_CHANGING } = BROWSER_ACTION_LEVELS;

// Read-only CDP stays observable.
assert.equal(classifyCdpMethod('Page.captureScreenshot'), OBSERVE);
assert.equal(classifyCdpMethod('DOM.getDocument'), OBSERVE);
assert.equal(classifyCdpMethod('Target.getTargets'), OBSERVE);

// Execution / input synthesis / unknown methods fail closed.
assert.equal(classifyCdpMethod('Runtime.evaluate'), STATE_CHANGING);
assert.equal(classifyCdpMethod('Runtime.callFunctionOn'), STATE_CHANGING);
assert.equal(classifyCdpMethod('Input.dispatchMouseEvent'), STATE_CHANGING);
assert.equal(classifyCdpMethod('Input.dispatchKeyEvent'), STATE_CHANGING);
assert.equal(classifyCdpMethod('Page.addScriptToEvaluateOnNewDocument'), STATE_CHANGING);
assert.equal(classifyCdpMethod('DOM.removeNode'), STATE_CHANGING);
assert.equal(classifyCdpMethod('SomeUnknownDomain.someMethod'), STATE_CHANGING);

const approvalToken = {
  approved: true,
  scope: STATE_CHANGING,
  expiresAt: Date.now() + 60_000,
};

// cdp.send Runtime.evaluate without approval token is denied.
let decision = buildBrowserPolicyDecision(
  { type: 'cdp.send', method: 'Runtime.evaluate', targetId: 't1', params: { expression: '1+1' } },
  {},
);
assert.equal(decision.allowed, false);
assert.equal(decision.reason, 'denied_state_changing_v1');

// With a valid approval token it is allowed.
decision = buildBrowserPolicyDecision(
  { type: 'cdp.send', method: 'Runtime.evaluate', targetId: 't1', params: { expression: '1+1' }, approvalToken },
  {},
);
assert.equal(decision.allowed, true, JSON.stringify(decision));

// Dangerous CDP methods are denied even with an approval token.
decision = buildBrowserPolicyDecision(
  { type: 'cdp.send', method: 'Browser.close', approvalToken },
  {},
);
assert.equal(decision.allowed, false);
assert.equal(decision.reason, 'denied_dangerous_cdp_method');

// Dangerous action text inside CDP params is denied outright,
// matching the page.click / input.* dangerous-text rule.
decision = buildBrowserPolicyDecision(
  {
    type: 'cdp.send',
    method: 'Input.dispatchKeyEvent',
    targetId: 't1',
    params: { text: '删除订单' },
    approvalToken,
  },
  {},
);
assert.equal(decision.allowed, false);
assert.equal(decision.reason, 'denied_dangerous_action');

// Observe-level actions need no token.
decision = buildBrowserPolicyDecision(
  { type: 'cdp.send', method: 'Page.captureScreenshot', targetId: 't1', params: {} },
  {},
);
assert.equal(decision.allowed, true, JSON.stringify(decision));

console.log('Browser policy boundaries passed');
