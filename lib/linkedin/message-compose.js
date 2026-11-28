const LinkoutError = require("../errors/linkout-error");
const { detectPageState } = require("../browser/detect-page-state");
const { sleep } = require("../interactions/timing");

function clean(value) {
  return String(value || "").trim().replace(/\s+/g, " ");
}

async function resolveComposeControl(compose, name, candidates) {
  const selector = candidates.join(",");
  const handles = typeof compose.root.$$ === "function"
    ? await compose.root.$$(selector)
    : [];
  if (typeof compose.root.$$ !== "function") {
    for (const candidate of candidates) {
      const handle = await compose.root.$(candidate);
      if (handle && !handles.includes(handle)) handles.push(handle);
    }
  }

  const visible = [];
  for (const handle of handles) {
    if (typeof handle.isIntersectingViewport === "function") {
      if (await handle.isIntersectingViewport()) visible.push(handle);
    } else if (typeof handle.boundingBox === "function") {
      if (await handle.boundingBox()) visible.push(handle);
    } else {
      visible.push(handle);
    }
  }
  if (visible.length === 1) {
    return { ...compose, name, selector, handle: visible[0] };
  }
  if (visible.length > 1) {
    throw new LinkoutError(
      "AMBIGUOUS_COMPOSE_CONTROL",
      `Found multiple visible message.${name} controls in the verified compose`,
      { workflow: "message", element: name, selector }
    );
  }
  throw new LinkoutError(
    "SELECTOR_NOT_FOUND",
    `Could not find message.${name} in the verified compose`,
    { workflow: "message", element: name, candidates: [...candidates] }
  );
}

async function waitForComposeControl(
  compose,
  name,
  candidates,
  { controlTimeout = 10000, controlInterval = 250 } = {}
) {
  const deadline = Date.now() + Math.max(0, controlTimeout);
  do {
    try {
      return await resolveComposeControl(compose, name, candidates);
    } catch (error) {
      if (!error || error.code !== "SELECTOR_NOT_FOUND") throw error;
      if (Date.now() >= deadline) throw error;
    }
    await sleep(controlInterval);
  } while (Date.now() <= deadline);
}

async function readMessageState(root, editorSelector) {
  return root.evaluate((element, selector) => {
    const normalize = (value) => String(value || "").trim().replace(/\s+/g, " ");
    const editors = Array.from(element.querySelectorAll(selector));
    const editor = editors.find((element) => element.getClientRects().length) || editors[0];
    const events = Array.from(
      element.querySelectorAll(".msg-s-message-list__event")
    );
    const latest = events.at(-1);
    const message = latest && (
      latest.querySelector(".msg-s-event-listitem__body") ||
      Array.from(latest.querySelectorAll("p")).find((element) =>
        normalize(element.textContent)
      )
    );

    return {
      editorText: normalize(editor && editor.textContent),
      lastMessage: normalize(message && message.textContent),
    };
  }, editorSelector);
}

async function waitForMessageSent(
  page,
  root,
  editorSelector,
  expectedMessage,
  {
    timeout = 10000,
    interval = 250,
    detectState = detectPageState,
  } = {}
) {
  const deadline = Date.now() + Math.max(0, timeout);
  const expected = clean(expectedMessage);
  do {
    const state = await detectState(page);
    if (state && state.stop) {
      throw new LinkoutError(
        "PAGE_STATE_STOP",
        `LinkedIn interaction stopped: ${state.state}`,
        { state: state.state }
      );
    }

    const snapshot = await readMessageState(root, editorSelector);
    if (snapshot.editorText === "" && snapshot.lastMessage === expected) {
      return snapshot;
    }

    if (Date.now() >= deadline) break;
    await sleep(interval);
  } while (Date.now() <= deadline);

  throw new LinkoutError(
    "SENT_STATE_NOT_VERIFIED",
    "LinkedIn did not show the exact sent message before timeout"
  );
}

module.exports = {
  resolveComposeControl,
  waitForComposeControl,
  readMessageState,
  waitForMessageSent,
};
