import React, { useEffect, useRef, useState } from "react";

const SITE_KEY = "6LdCKlEuAAAAAAF0dkxY6wu30zk-hHXrX7u24y3n";
const SCRIPT_ID = "google-recaptcha-enterprise-checkbox";
const SCRIPT_TIMEOUT_MS = 12_000;
const READY_TIMEOUT_MS = 10_000;

type RecaptchaApi = {
  ready: (callback: () => void) => void;
  render: (
    container: HTMLElement,
    parameters: {
      sitekey: string;
      theme?: "light" | "dark";
      size?: "normal" | "compact";
      callback: (token: string) => void;
      "expired-callback": () => void;
      "error-callback": () => void;
    }
  ) => number;
  reset: (widgetId?: number) => void;
};

declare global {
  interface Window {
    grecaptcha?: { enterprise?: RecaptchaApi };
  }
}

interface RecaptchaCheckboxProps {
  onTokenChange: (token: string) => void;
}

let scriptPromise: Promise<void> | null = null;

function waitForEnterpriseReady(): Promise<void> {
  const enterprise = window.grecaptcha?.enterprise;
  if (!enterprise) {
    return Promise.reject(new Error("Google reCAPTCHA Enterprise API is unavailable after script load."));
  }

  return new Promise((resolve, reject) => {
    const timeout = window.setTimeout(() => {
      reject(new Error("Google reCAPTCHA Enterprise did not become ready in time."));
    }, READY_TIMEOUT_MS);

    try {
      enterprise.ready(() => {
        window.clearTimeout(timeout);
        resolve();
      });
    } catch (error) {
      window.clearTimeout(timeout);
      reject(error instanceof Error ? error : new Error("Google reCAPTCHA readiness check failed."));
    }
  });
}

function loadEnterpriseScript(): Promise<void> {
  if (window.grecaptcha?.enterprise) return waitForEnterpriseReady();
  if (scriptPromise) return scriptPromise;

  const pending = new Promise<void>((resolve, reject) => {
    let script = document.getElementById(SCRIPT_ID) as HTMLScriptElement | null;

    // A previous component instance may have left behind a script element
    // whose load event already fired before its API became available. With no
    // active shared promise and no API, that element cannot complete this load.
    if (script) {
      script.remove();
    }

    script = document.createElement("script");
    script.id = SCRIPT_ID;
    script.src = "https://www.google.com/recaptcha/enterprise.js?render=explicit";
    script.async = true;
    script.defer = true;

    let settled = false;
    const timeout = window.setTimeout(() => {
      finishWithError(new Error("Google reCAPTCHA script load timed out."));
    }, SCRIPT_TIMEOUT_MS);

    const cleanup = () => {
      window.clearTimeout(timeout);
      script.removeEventListener("load", handleLoad);
      script.removeEventListener("error", handleError);
    };

    const finishWithError = (error: Error) => {
      if (settled) return;
      settled = true;
      cleanup();
      script.remove();
      reject(error);
    };

    const handleLoad = () => {
      script.dataset.loaded = "true";
      waitForEnterpriseReady().then(() => {
        if (settled) return;
        settled = true;
        cleanup();
        resolve();
      }).catch((error: unknown) => {
        finishWithError(error instanceof Error ? error : new Error("Google reCAPTCHA initialization failed."));
      });
    };

    const handleError = () => {
      finishWithError(new Error("Google reCAPTCHA could not be loaded."));
    };

    // Attach listeners before insertion so cached script loads cannot race them.
    script.addEventListener("load", handleLoad, { once: true });
    script.addEventListener("error", handleError, { once: true });
    document.head.appendChild(script);
  });

  scriptPromise = pending;
  pending.then(
    () => {
      if (scriptPromise === pending) scriptPromise = null;
    },
    () => {
      if (scriptPromise === pending) scriptPromise = null;
    }
  );
  return pending;
}

export const RecaptchaCheckbox: React.FC<RecaptchaCheckboxProps> = ({ onTokenChange }) => {
  const containerRef = useRef<HTMLDivElement>(null);
  const widgetIdRef = useRef<number | null>(null);
  const callbackRef = useRef(onTokenChange);
  const [status, setStatus] = useState<"loading" | "loaded" | "verified" | "error">("loading");
  const [retryCount, setRetryCount] = useState(0);

  useEffect(() => {
    callbackRef.current = onTokenChange;
  }, [onTokenChange]);

  useEffect(() => {
    let active = true;
    setStatus("loading");
    callbackRef.current("");

    loadEnterpriseScript().then(() => {
      if (!active || !containerRef.current || !window.grecaptcha?.enterprise) return;

      try {
        widgetIdRef.current = window.grecaptcha.enterprise.render(containerRef.current, {
          sitekey: SITE_KEY,
          theme: "light",
          size: "normal",
          callback: (token) => {
            callbackRef.current(token);
            setStatus("verified");
          },
          "expired-callback": () => {
            callbackRef.current("");
            setStatus("loaded");
          },
          "error-callback": () => {
            callbackRef.current("");
            setStatus("error");
          }
        });
        setStatus("loaded");
      } catch (error) {
        console.error("[reCAPTCHA] Enterprise widget render failed:", error);
        setStatus("error");
      }
    }).catch((error: unknown) => {
      if (!active) return;
      console.error("[reCAPTCHA] Enterprise initialization failed:", error);
      setStatus("error");
    });

    return () => {
      active = false;
      if (widgetIdRef.current !== null && window.grecaptcha?.enterprise) {
        try {
          window.grecaptcha.enterprise.reset(widgetIdRef.current);
        } catch (error) {
          console.warn("[reCAPTCHA] Widget cleanup failed:", error);
        }
      }
      widgetIdRef.current = null;
      callbackRef.current("");
    };
  }, [retryCount]);

  return (
    <div className="rounded-xl border border-slate-200 bg-slate-50 p-3 space-y-2">
      <div ref={containerRef} className="min-h-[78px] flex items-center justify-start" />
      <div className="flex items-center justify-between gap-3">
        <p className={`text-[11px] ${status === "error" ? "text-red-600" : "text-slate-500"}`} role="status" aria-live="polite">
          {status === "loading" && "Loading Google reCAPTCHA…"}
          {status === "loaded" && "Select the checkbox to verify you are human."}
          {status === "verified" && "CAPTCHA verified. You can continue."}
          {status === "error" && "CAPTCHA could not load. Check your connection and retry."}
        </p>
        {status === "error" && (
          <button
            type="button"
            onClick={() => {
              callbackRef.current("");
              setRetryCount((count) => count + 1);
            }}
            className="shrink-0 text-[11px] font-semibold text-brand-primary hover:underline"
          >
            Retry
          </button>
        )}
      </div>
    </div>
  );
};
