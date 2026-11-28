const LinkoutError = require("../errors/linkout-error");
const selectors = require("../selectors/actions").message;
const { detectPageState } = require("../browser/detect-page-state");
const { sleep } = require("../interactions/timing");
const { disposeResolved, resolveAction } = require("./mutation-runtime");

function profilePath(value) {
  try {
    const path = new URL(String(value)).pathname.replace(/\/+$/, "");
    return decodeURIComponent(path).toLowerCase();
  } catch (_) {
    return "";
  }
}

function targetNotVerified(message, details = {}) {
  return new LinkoutError("TARGET_PROFILE_NOT_VERIFIED", message, details);
}

async function inspectProfileMessageTarget(handle) {
  return handle.evaluate((element) => {
    const card = element.closest('[data-view-name="profile-top-card"]') ||
      element.closest("section");
    const heading = card && card.querySelector("h1,h2");
    return {
      fullName: String((heading && heading.textContent) || "")
        .trim()
        .replace(/\s+/g, " "),
      href: String(element.href || element.getAttribute("href") || ""),
    };
  });
}

async function resolveProfileMessageTarget(page, requestedUrl, data = {}) {
  const requestedPath = profilePath(requestedUrl);
  const currentPath = profilePath(await page.url());
  if (!requestedPath.startsWith("/in/") || currentPath !== requestedPath) {
    throw targetNotVerified("LinkedIn did not open the requested profile", {
      requestedPath,
      currentPath,
    });
  }

  let resolved;
  try {
    resolved = await resolveAction(page, "message", "profileOpen", selectors.open, data);
  } catch (error) {
    if (error && error.code === "SELECTOR_NOT_FOUND") {
      throw targetNotVerified("Could not find Message in the requested profile card", {
        requestedPath,
      });
    }
    throw error;
  }

  let target;
  let primaryError;
  try {
    target = await inspectProfileMessageTarget(resolved.handle);
  } catch (error) {
    primaryError = error;
    throw error;
  } finally {
    await disposeResolved(resolved, primaryError);
  }
  let composeUrl;
  try {
    composeUrl = new URL(target.href, "https://www.linkedin.com");
  } catch (_) {
    throw targetNotVerified("The requested profile Message link is invalid");
  }

  const recipient = composeUrl.searchParams.get("recipient");
  if (!target.fullName || composeUrl.pathname !== "/messaging/compose/" || !recipient) {
    throw targetNotVerified("The requested profile Message target is incomplete", {
      requestedPath,
    });
  }

  const [firstName = "", ...remainingNameParts] = target.fullName.split(" ");
  return {
    context: resolved.context,
    selector: resolved.selector,
    href: composeUrl.href,
    profilePath: requestedPath,
    recipient,
    profileData: {
      fullName: target.fullName,
      firstName,
      lastName: remainingNameParts.join(" "),
    },
  };
}

async function inspectComposeRoot(root, expectedPath, expectedRecipient) {
  return root.evaluate(
    (element, { path, recipient }) => {
      const pathOf = (value) => {
        try {
          return decodeURIComponent(new URL(String(value), location.origin).pathname)
            .replace(/\/+$/, "")
            .toLowerCase();
        } catch (_) {
          return "";
        }
      };
      const identitySelector = [
        ":scope > header",
        ".msg-overlay-bubble-header",
        ".msg-overlay-bubble-header__details",
        ".msg-thread__link-to-profile",
        '[data-view-name="conversation-header"]',
        '[data-view-name="message-overlay-header"]',
      ].join(",");
      const identityRoots = Array.from(element.querySelectorAll(identitySelector));
      const links = Array.from(new Set(identityRoots.flatMap((identityRoot) => [
        ...(identityRoot.matches("a[href]") ? [identityRoot] : []),
        ...identityRoot.querySelectorAll("a[href]"),
      ]))).filter((link) => link.getClientRects().length > 0);
      const profilePaths = links
        .map((link) => pathOf(link.href || link.getAttribute("href")))
        .filter((value) => value.startsWith("/in/"));
      const recipientIds = links.flatMap((link) => {
        try {
          const value = new URL(
            String(link.href || link.getAttribute("href")),
            location.origin
          ).searchParams.get("recipient");
          return value ? [value] : [];
        } catch (_) {
          return [];
        }
      });

      return {
        visible: element.getClientRects().length > 0,
        profilePaths,
        recipientIds,
        headerPathMatch: profilePaths.includes(path),
        headerRecipientMatch: recipientIds.includes(recipient),
        ready:
          Array.from(element.querySelectorAll([
            '[role="textbox"][contenteditable="true"]',
            '.msg-form__contenteditable[contenteditable="true"]',
            ".msg-form__contenteditable",
          ].join(","))).filter((control) => control.getClientRects().length > 0).length === 1 &&
          Array.from(element.querySelectorAll([
            'button[type="submit"][aria-label*="Send"]',
            ".msg-form__send-button",
          ].join(","))).filter((control) => control.getClientRects().length > 0).length === 1,
      };
    },
    { path: expectedPath, recipient: expectedRecipient }
  );
}

async function pageComposeRoots(page) {
  if (typeof page.$$ !== "function") return [];
  return page.$$(selectors.composeRoot.join(","));
}

async function frameComposeRoot(frame) {
  try {
    const path = new URL(String(frame.url())).pathname;
    if (!path.includes("/messaging/") && !path.includes("/preload/")) return null;
  } catch (_) {
    return null;
  }
  return frame.$("body");
}

function contextComposeRecipientMatches(context, expectedRecipient) {
  try {
    const url = new URL(String(context.url()));
    return (
      url.pathname === "/messaging/compose/" &&
      url.searchParams.get("recipient") === expectedRecipient
    );
  } catch (_) {
    return false;
  }
}

async function verifyComposeRecipient(
  page,
  target,
  {
    recipientTimeout = 30000,
    recipientInterval = 250,
    detectState = detectPageState,
  } = {}
) {
  const deadline = Date.now() + Math.max(0, recipientTimeout);
  do {
    const state = await detectState(page);
    if (state && state.stop && state.state !== "unknown") {
      throw new LinkoutError(
        "PAGE_STATE_STOP",
        `LinkedIn interaction stopped: ${state.state}`,
        { state: state.state }
      );
    }

    const frames = typeof page.frames === "function" ? page.frames() : [];
    const candidates = (await pageComposeRoots(page)).map((root) => ({
      context: page,
      root,
    }));
    for (const frame of frames) {
      const root = await frameComposeRoot(frame);
      if (root) candidates.push({ context: frame, root });
    }

    const verified = [];
    for (const candidate of candidates) {
      const details = await inspectComposeRoot(
        candidate.root,
        target.profilePath,
        target.recipient
      );
      const urlRecipientMatch = contextComposeRecipientMatches(
        candidate.context,
        target.recipient
      );
      if (
        details.visible &&
        details.ready &&
        (details.headerPathMatch || details.headerRecipientMatch || urlRecipientMatch)
      ) {
        verified.push({
          ...candidate,
          signal: urlRecipientMatch
            ? "compose-url"
            : details.headerRecipientMatch
              ? "recipient"
              : "profile",
        });
      }
    }
    if (verified.length === 1) return verified[0];
    if (verified.length > 1) {
      throw targetNotVerified("More than one visible compose matched the requested profile", {
        requestedPath: target.profilePath,
      });
    }

    if (Date.now() >= deadline) break;
    await sleep(recipientInterval);
  } while (Date.now() <= deadline);

  throw targetNotVerified("Could not verify the opened compose recipient", {
    requestedPath: target.profilePath,
    expectedName: target.profileData.fullName,
  });
}

module.exports = {
  inspectProfileMessageTarget,
  resolveProfileMessageTarget,
  inspectComposeRoot,
  verifyComposeRecipient,
};
