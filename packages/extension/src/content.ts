import { getChromeApi, type ContentRequest, type ContentResponse } from "./chrome-api";
import {
  extractNextDataFromHtmlText,
  isBucklerDataUrl,
  parseBucklerProfileUrl,
} from "./parser";

async function fetchBucklerDataJson(url: string, label: string): Promise<ContentResponse> {
  if (!isBucklerDataUrl(url)) {
    return {
      ok: false,
      error: `Refused non-Buckler _next/data URL: ${url}`,
    };
  }

  const res = await fetch(url, {
    method: "GET",
    credentials: "include",
    headers: {
      Accept: "application/json",
    },
    signal: AbortSignal.timeout(15_000),
  });

  if (!res.ok) {
    return {
      ok: false,
      error: `Buckler returned HTTP ${res.status} while fetching ${label}`,
    };
  }

  const contentType = res.headers.get("content-type") ?? "";
  if (!contentType.toLowerCase().includes("application/json")) {
    return {
      ok: false,
      error:
        "Buckler returned non-JSON content (Capcom ID login session may have expired — refresh the page and log in).",
    };
  }

  const payload: unknown = await res.json();
  return {
    ok: true,
    payload,
  };
}

async function handleContentRequest(request: ContentRequest): Promise<ContentResponse> {
  if (request.type === "GET_NEXT_DATA") {
    const nextDataEl = document.getElementById("__NEXT_DATA__");
    const rawJsonText = nextDataEl?.textContent ?? "";
    if (rawJsonText.trim().length === 0) {
      return {
        ok: false,
        error:
          "Could not find #__NEXT_DATA__ on this page. Open your Buckler Ranked Battlelog and ensure you are logged in.",
      };
    }
    const context = extractNextDataFromHtmlText(rawJsonText);
    return {
      ok: true,
      pageUrl: window.location.href,
      context,
    };
  }

  if (request.type === "FETCH_BATTLELOG_PAGE") {
    return fetchBucklerDataJson(request.url, "battlelog page");
  }

  if (request.type === "FETCH_PLAY_PAGE") {
    return fetchBucklerDataJson(request.url, "play data");
  }

  return {
    ok: false,
    error: "Unknown content script request",
  };
}

const chromeApi = getChromeApi();

// Synchronous top-level listener registration required for MV3 content scripts.
chromeApi.runtime.onMessage.addListener((message, _sender, sendResponse) => {
  const req = message as ContentRequest | undefined;
  if (
    !req ||
    (req.type !== "GET_NEXT_DATA" &&
      req.type !== "FETCH_BATTLELOG_PAGE" &&
      req.type !== "FETCH_PLAY_PAGE")
  ) {
    return;
  }

  void (async () => {
    try {
      const response = await handleContentRequest(req);
      sendResponse(response);
    } catch (error) {
      sendResponse({
        ok: false,
        error: error instanceof Error ? error.message : String(error),
      } satisfies ContentResponse);
    }
  })();

  return true;
});

function notifySessionReadyIfAuthenticated(): void {
  const rawJsonText = document.getElementById("__NEXT_DATA__")?.textContent ?? "";
  if (rawJsonText.trim().length === 0) {
    return;
  }
  try {
    const context = extractNextDataFromHtmlText(rawJsonText);
    const hasLoggedInSignal =
      context.initialReplayList !== null ||
      context.profileCurrentMr !== null ||
      parseBucklerProfileUrl(window.location.href) !== null;
    if (!hasLoggedInSignal) {
      return;
    }
    void chromeApi.runtime
      .sendMessage({
        type: "BUCKLER_SESSION_READY",
        pageUrl: window.location.href,
      })
      .catch(() => undefined);
  } catch {
    // Ignore unauthenticated/non-Next Buckler pages.
  }
}

notifySessionReadyIfAuthenticated();
