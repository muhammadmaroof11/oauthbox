// A stand-in for Google Identity Services (https://accounts.google.com/gsi/client): the "Sign in with Google"
// button, One Tap, the HTML data-attribute API, and the OAuth token and code clients. Instead of Google's
// account chooser it shows an in-page chooser listing the simulator's users, with a scenario dropdown.

export function gsiClientScript(baseUrl: string) {
  return `/* oauthbox: simulated Google Identity Services client. Not Google's code. */
(() => {
  const BASE = ${JSON.stringify(baseUrl)};
  let idConfig = null;

  const post = async (path, body) => {
    const res = await fetch(BASE + path, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
    const json = await res.json();
    if (!res.ok) throw json;
    return json;
  };

  // The account chooser: one button per user, a scenario dropdown, and Cancel.
  async function chooser(title, onPick, onCancel) {
    document.getElementById("oauthbox-gsi")?.remove();
    const { accounts } = await (await fetch(BASE + "/gsi/accounts")).json();
    const { scenarios } = await (await fetch(BASE + "/__mock/scenarios")).json();
    const box = document.createElement("div");
    box.id = "oauthbox-gsi";
    box.setAttribute("role", "dialog");
    box.setAttribute("aria-label", "Sign in with Google (simulated)");
    box.style.cssText = "position:fixed;top:16px;right:16px;z-index:2147483647;width:340px;background:#fff;border:1px solid #dadce0;border-radius:8px;box-shadow:0 2px 10px rgba(0,0,0,.2);padding:16px;font:14px system-ui,sans-serif;color:#202124";
    const h = document.createElement("div");
    h.textContent = title;
    h.style.cssText = "font-weight:500;margin-bottom:8px";
    const select = document.createElement("select");
    select.setAttribute("aria-label", "Scenario");
    select.style.cssText = "width:100%;margin-bottom:8px";
    for (const s of scenarios) select.add(new Option(s, s, s === "success", s === "success"));
    box.append(h, select);
    for (const a of accounts) {
      const b = document.createElement("button");
      b.type = "button";
      b.textContent = "Continue as " + a.name;
      b.title = a.email;
      b.dataset.email = a.email;
      b.style.cssText = "display:block;width:100%;margin:4px 0;padding:8px;text-align:left;border:1px solid #dadce0;border-radius:4px;background:#fff;cursor:pointer";
      b.onclick = () => { box.remove(); onPick(a.email, select.value); };
      box.append(b);
    }
    const cancel = document.createElement("button");
    cancel.type = "button";
    cancel.textContent = "Cancel";
    cancel.onclick = () => { box.remove(); onCancel?.(); };
    box.append(cancel);
    document.body.append(box);
  }

  const notification = (type, reason) => ({
    isDisplayMoment: () => type === "display", isDisplayed: () => type === "display", isNotDisplayed: () => false,
    isSkippedMoment: () => type === "skipped", isDismissedMoment: () => type === "dismissed",
    getMomentType: () => type, getSkippedReason: () => reason, getDismissedReason: () => reason, getNotDisplayedReason: () => undefined,
  });

  function deliver(config, response) {
    if ((config.ux_mode === "redirect" || !config.callback) && config.login_uri) {
      // Redirect mode: POST the credential to login_uri with the double-submit CSRF cookie, as Google does.
      const csrf = Math.random().toString(36).slice(2) + Math.random().toString(36).slice(2);
      document.cookie = "g_csrf_token=" + csrf + "; path=/";
      const form = document.createElement("form");
      form.method = "POST";
      form.action = config.login_uri;
      for (const [k, v] of Object.entries({ credential: response.credential, g_csrf_token: csrf, select_by: response.select_by })) {
        const i = document.createElement("input");
        i.type = "hidden"; i.name = k; i.value = v;
        form.append(i);
      }
      document.body.append(form);
      form.submit();
      return;
    }
    const cb = typeof config.callback === "string" ? window[config.callback] : config.callback;
    cb?.(response);
  }

  function signIn(selectBy, moment) {
    if (!idConfig) throw new Error("google.accounts.id.initialize() must be called first");
    moment?.(notification("display"));
    chooser("Sign in to " + location.hostname + " with Google", async (email, scenario) => {
      try {
        const r = await post("/gsi/credential", { client_id: idConfig.client_id, email, nonce: idConfig.nonce, scenario, select_by: selectBy });
        moment?.(notification("dismissed", "credential_returned"));
        deliver(idConfig, { credential: r.credential, select_by: r.select_by, clientId: idConfig.client_id });
      } catch (e) {
        console.error("[oauthbox gsi]", e);
        moment?.(notification("skipped", "issuing_failed"));
      }
    }, () => moment?.(notification("skipped", "user_cancel")));
  }

  const id = {
    initialize(config) { idConfig = config; },
    renderButton(parent, options = {}) {
      const b = document.createElement("button");
      b.type = "button";
      b.textContent = { signup_with: "Sign up with Google", continue_with: "Continue with Google", signin: "Sign in" }[options.text] ?? "Sign in with Google";
      b.dataset.oauthbox = "gsi-button";
      b.onclick = () => signIn("btn");
      parent.replaceChildren(b);
    },
    prompt(moment) { signIn("user", moment); },
    cancel() { document.getElementById("oauthbox-gsi")?.remove(); },
    disableAutoSelect() {},
    storeCredential() {},
    revoke(hint, done) { done?.({ successful: true }); },
  };

  function chooseThen(cfg, scope, run) {
    chooser("Allow access to your Google Account", async (email, scenario) => {
      try { cfg.callback(await run(email, scenario)); }
      catch (e) { (cfg.error_callback ?? cfg.callback)?.({ type: "unknown", ...e }); }
    }, () => cfg.error_callback?.({ type: "popup_closed", message: "Popup window closed" }));
  }

  const oauth2 = {
    initTokenClient(cfg) {
      return {
        requestAccessToken(override = {}) {
          const scope = override.scope ?? cfg.scope;
          chooseThen(cfg, scope, (email, scenario) => post("/gsi/token", { client_id: cfg.client_id, scope, email, scenario, include_granted_scopes: cfg.include_granted_scopes !== false }));
        },
      };
    },
    initCodeClient(cfg) {
      return {
        requestCode() {
          if (cfg.ux_mode === "redirect") {
            const q = new URLSearchParams({ client_id: cfg.client_id, redirect_uri: cfg.redirect_uri, response_type: "code", scope: cfg.scope, access_type: "offline", ...(cfg.state ? { state: cfg.state } : {}) });
            location.href = BASE + "/o/oauth2/v2/auth?" + q;
            return;
          }
          chooseThen(cfg, cfg.scope, (email, scenario) => post("/gsi/code", { client_id: cfg.client_id, scope: cfg.scope, email, scenario }));
        },
      };
    },
    hasGrantedAllScopes: (r, ...s) => s.every((x) => (r?.scope ?? "").split(" ").includes(x)),
    hasGrantedAnyScope: (r, ...s) => s.some((x) => (r?.scope ?? "").split(" ").includes(x)),
    revoke(token, done) {
      fetch(BASE + "/revoke?token=" + encodeURIComponent(token), { method: "POST" }).then((r) => done?.({ successful: r.ok }));
    },
  };

  window.google = Object.assign(window.google || {}, { accounts: { id, oauth2 } });

  // The HTML API: <div id="g_id_onload" data-client_id=... data-callback=... data-login_uri=...> and <div class="g_id_signin">.
  function fromHtml() {
    const onload = document.getElementById("g_id_onload");
    if (!onload) return;
    const d = onload.dataset;
    id.initialize({ client_id: d.client_id, callback: d.callback, login_uri: d.login_uri, ux_mode: d.ux_mode, nonce: d.nonce });
    for (const el of document.querySelectorAll(".g_id_signin")) id.renderButton(el, { text: el.dataset.text });
    if (d.auto_prompt !== "false") id.prompt();
  }
  if (document.readyState === "loading") document.addEventListener("DOMContentLoaded", fromHtml);
  else fromHtml();
  window.onGoogleLibraryLoad?.();
})();
`;
}
