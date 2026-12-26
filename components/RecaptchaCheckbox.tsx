import React, { useEffect, useRef, useState } from "react";

const SITE_KEY = "6LdCKIEuAAAAAAF0dkxY6wu30zk-hHXrX7u24y3n";
const SCRIPT_ID = "google-recaptcha-enterprise-checkbox";

type RecaptchaApi = {
  ready: (callback: () => void) => void;
  render: (container: HTMLElement, parameters: {
    sitekey: string;
    theme?: "light" | "dark";
    size?: "normal" | "compact";
    callback: (token: string) => void;
    "expired-callback": () => void;
    "error-callback": () => void;
  }) => number;
  reset: (widgetId?: number) => void;
};

declare global {
  interface Window { grecaptcha?: { enterprise?: RecaptchaApi }; }
}

interface RecaptchaCheckboxProps { onTokenChange: (token: string) => void; }

let scriptPromise: Promise<void> | null = null;

function loadEnterpriseScript(): Promise<void> {
  if (window.grecaptcha?.enterprise?.render) return Promise.resolve();
  if (scriptPromise) return scriptPromise;

  scriptPromise = new Promise((resolve, reject) => {
    let script = document.getElementById(SCRIPT_ID) as HTMLScriptElement | null;
    let settled = false;
    let timeoutId = 0;
    const finish = (error?: Error) => {
      if (settled) return;
      settled = true;
      window.clearTimeout(timeoutId);
      if (error) { scriptPromise = null; reject(error); return; }
      if (window.grecaptcha?.enterprise?.render) { resolve(); return; }
      scriptPromise = null;
      reject(new Error("Google reCAPTCHA Enterprise loaded without its checkbox API."));
    };
    timeoutId = window.setTimeout(() => finish(new Error("Timed out loading Google reCAPTCHA Enterprise.")), 15000);

    if (!script) {
      script = document.createElement("script");
      script.id = SCRIPT_ID;
      script.src = "https://www.google.com/recaptcha/enterprise.js?render=explicit";
      script.async = true;
      script.defer = true;
    }
    script.addEventListener("load", () => { script!.dataset.loaded = "true"; finish(); }, { once: true });
    script.addEventListener("error", () => finish(new Error("Browser could not download Google reCAPTCHA Enterprise.")), { once: true });
    if (window.grecaptcha?.enterprise?.render) { finish(); return; }
    if (!script.isConnected) document.head.appendChild(script);
    else if (script.dataset.loaded === "true") finish();
  });
  return scriptPromise;
}

export const RecaptchaCheckbox: React.FC<RecaptchaCheckboxProps> = ({ onTokenChange }) => {
  const containerRef = useRef<HTMLDivElement>(null);
  const widgetIdRef = useRef<number | null>(null);
  const callbackRef = useRef(onTokenChange);
  const [status, setStatus] = useState<"loading" | "loaded" | "verified" | "error">("loading");

  useEffect(() => { callbackRef.current = onTokenChange; }, [onTokenChange]);

  useEffect(() => {
    let active = true;
    loadEnterpriseScript().then(() => {
      const api = window.grecaptcha?.enterprise;
      if (!active || !containerRef.current || !api?.render) return;
      api.ready(() => {
        if (!active || !containerRef.current || !window.grecaptcha?.enterprise?.render) return;
        try {
          widgetIdRef.current = window.grecaptcha.enterprise.render(containerRef.current, {
            sitekey: SITE_KEY, theme: "light", size: "normal",
            callback: (token) => { callbackRef.current(token); setStatus("verified"); },
            "expired-callback": () => { callbackRef.current(""); setStatus("loaded"); },
            "error-callback": () => { callbackRef.current(""); setStatus("error"); },
          });
          setStatus("loaded");
        } catch (error) {
          console.error("[EchoNote CAPTCHA] Checkbox render failed:", error);
          setStatus("error");
        }
      });
    }).catch((error: unknown) => {
      console.error("[EchoNote CAPTCHA] Script initialization failed:", error);
      if (active) setStatus("error");
    });

    return () => {
      active = false;
      if (widgetIdRef.current !== null && window.grecaptcha?.enterprise) window.grecaptcha.enterprise.reset(widgetIdRef.current);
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
        {status === "error" && "CAPTCHA could not load. Check your connection, browser permissions, and allowed domain."}
      </p>
    </div>
  );
};