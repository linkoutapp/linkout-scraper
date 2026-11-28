const generateMessage = require("../helpers/generateMessage");
const { navigateLinkedIn } = require("../helpers/navigate-linkedin");
const selectors = require("../selectors/actions").message;
const { clickVisible, typeVisible } = require("../interactions/browser-input");
const { getActionPolicy, interactionOptions } = require("./mutation-runtime");
const {
  inspectProfileMessageTarget,
  resolveProfileMessageTarget,
  inspectComposeRoot,
  verifyComposeRecipient,
} = require("./message-target");
const {
  resolveComposeControl,
  waitForComposeControl,
  readMessageState,
  waitForMessageSent,
} = require("./message-compose");

async function message(page, cdp, data = {}) {
  const { url, message: template, confirm = false } = data;
  await navigateLinkedIn(page, url, data);
  const target = await resolveProfileMessageTarget(page, url, data);
  const { profileData } = target;

  const policy = getActionPolicy(cdp, data);
  const transaction = await policy.begin({
    operation: "message",
    target: url,
    confirm,
    page,
  });

  try {
    await navigateLinkedIn(page, target.href, {
      ...data,
      navigationTimeout: data.navigationTimeout === undefined
        ? 30000
        : data.navigationTimeout,
    });
    const compose = await verifyComposeRecipient(page, target, data);
    const renderedMessage = generateMessage(String(template || ""), profileData);
    const editor = await resolveComposeControl(compose, "editor", selectors.editor);
    await typeVisible(
      page,
      editor.selector,
      renderedMessage,
      {
        context: editor.context,
        target: editor.handle,
        detectState: data.detectState,
        minDelay: data.minDelay === undefined ? 30 : data.minDelay,
        maxDelay: data.maxDelay === undefined ? 110 : data.maxDelay,
        random: data.random,
        replace: true,
      }
    );
    const send = await waitForComposeControl(compose, "send", selectors.send, data);
    await clickVisible(page, send.handle, {
      ...interactionOptions(data),
      preferNative: send.context !== page,
    });
    await waitForMessageSent(
      page,
      compose.root,
      editor.selector,
      renderedMessage,
      data
    );
    await transaction.complete();
    return { status: "sent", profileData };
  } catch (error) {
    await transaction.reject(error.code || "MESSAGE_FAILED");
    throw error;
  }
}

module.exports = message;
module.exports.inspectProfileMessageTarget = inspectProfileMessageTarget;
module.exports.resolveProfileMessageTarget = resolveProfileMessageTarget;
module.exports.inspectComposeRoot = inspectComposeRoot;
module.exports.verifyComposeRecipient = verifyComposeRecipient;
module.exports.resolveComposeControl = resolveComposeControl;
module.exports.waitForComposeControl = waitForComposeControl;
module.exports.readMessageState = readMessageState;
module.exports.waitForMessageSent = waitForMessageSent;
