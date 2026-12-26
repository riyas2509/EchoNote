import React, { useEffect, useRef, useState } from "react";

const SITE_KEY = "6LdCKlEuAAAAAAF0dkxY6wu30zk-hHXrX7u24y3n";
const SCRIPT_ID = "google-recaptcha-enterprise-checkbox";

type RecaptchaApi = {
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

function loadEnterpriseScript(): Promise<void> {
  if (window.grecaptcha?.enterprise) return Promise.resolve();
  if (scriptPromise) return scriptPromise;

  scriptPromise = new Promise((resolve, reject) => {
    let script = document.getElementById(SCRIPT_ID) as HTMLScriptElement | null;
    const created = !script;

    if (!script) {
      script = document.createElement("script");
      script.id = SCRIPT_ID;
      script.src = "https://www.google.com/recaptcha/enterprise.js?render=explicit";
      script.async = true;
      script.defer = true;
    }

    const activeScript = script;
    const cleanup = () => {
      activeScript.removeEventListener("load", handleLoad);
      activeScript.removeEventListener("error", handleError);
    };
    const handleLoad = () => {
      cleanup();
      if (window.grecaptcha?.enterprise) {
        activeScript.dataset.loaded = "true";
        resolve();
      } else {
        scriptPromise = null;
        reject(new Error("Google reCAPTCHA loaded without exposing the Enterprise API."));
      }
    };
    const handleError = () => {
      cleanup();
      scriptPromise = null;
      activeScript.remove();
      reject(new Error("Google reCAPTCHA could not be loaded."));
    };

    // Register listeners BEFORE insertion. Appending first can race a cached,
    // fast-loading script and leave the initial Sign In widget waiting forever.
    activeScript.addEventListener("load", handleLoad, { once: true });
    activeScript.addEventListener("error", handleError, { once: true });

    if (created) {
      document.head.appendChild(activeScript);
    } else if (activeScript.dataset.loaded === "true") {
      cleanup();
      scriptPromise = null;
      reject(new Error("Google reCAPTCHA script is present but its Enterprise API is unavailable."));
    }
  });

  return scriptPromise;
}

export const RecaptchaCheckbox: React.FC<RecaptchaCheckboxProps> = ({ onTokenChange }) => {
  const containerRef = useRef<HTMLDivElement>(null);
  const widgetIdRef = useRef<number | null>(null);
  const callbackRef = useRef(onTokenChange);
  const [status, setStatus] = useState<"loading" | "loaded" | "verified" | "error">("loading");

  useEffect(() => {
    callbackRef.current = onTokenChange;
  }, [onTokenChange]);

  useEffect(() => {
    let active = true;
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
      } catch {
        setStatus("error");
      }
    }).catch(() => {
      if (active) setStatus("error");
    });

    return () => {
      active = false;
      if (widgetIdRef.current !== null && window.grecaptcha?.enterprise) {
        window.grecaptcha.enterprise.reset(widgetIdRef.current);
      }
      widgetIdRef.current = null;
      callbackRef.current("");
    };
  }, []);

  return (
    <div className="rounded-xl border border-slate-200 bg-slate-50 p-3 space-y-2">
      <div ref={containerRef} className="min-h-[78px] flex items-center justify-start" />
      <p className={`text-[11px] ${status === "error" ? "text-red-600" : "text-slate-500"}`} role="status" aria-live="polite">
        {status === "loading" && "Loading Google reCAPTCHA…"}
        {status === "loaded" && "Select the checkbox to verify you are human."}
        {status === "verified" && "CAPTCHA verified. You can continue."}
        {status === "error" && "CAPTCHA could not load. Check your connection and refresh the page."}
      </p>
    </div>
  );
};
