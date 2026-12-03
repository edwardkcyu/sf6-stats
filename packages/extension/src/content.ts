import { getChromeApi, type ContentRequest, type ContentResponse } from "./chrome-api";
import { extractNextDataFromHtmlText, isBucklerDataUrl } from "./parser";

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
    if (!isBucklerDataUrl(request.url)) {
      return {
        ok: false,
        error: `Refused non-Buckler _next/data URL: ${request.url}`,
      };
    }

    const res = await fetch(request.url, {
      method: "GET",
      credentials: "include",
      headers: {
        Accept: "application/json",
      },
    });

    if (!res.ok) {
      return {
        ok: false,
        error: `Buckler returned HTTP ${res.status} while fetching battlelog page`,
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

  return {
    ok: false,
    error: "Unknown content script request",
  };
}

const chromeApi = getChromeApi();

// Synchronous top-level listener registration required for MV3 content scripts.
chromeApi.runtime.onMessage.addListener((message, _sender, sendResponse) => {
  const req = message as ContentRequest | undefined;
  if (!req || (req.type !== "GET_NEXT_DATA" && req.type !== "FETCH_BATTLELOG_PAGE")) {
    return;
  }

  (async () => {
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
