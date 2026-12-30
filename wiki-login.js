(() => {
  "use strict";

  const AUTH_STORAGE_KEY = "carbon-frontier-google-session-v1";
  const ENDPOINTS = ["/api/wiki-auth", "/.netlify/functions/wiki-auth"];
  let pendingRegistration = null;
  let pendingResetEmail = "";

  const MODE_COPY = {
    login: {
      title: "Sign in",
      description: "Use Google or your Carbon Frontier email and password.",
      documentTitle: "Sign in | Carbon Frontier",
    },
    register: {
      title: "Create account",
      description: "Create an account and verify your email with a 6-digit code.",
      documentTitle: "Create account | Carbon Frontier",
    },
    reset: {
      title: "Reset password",
      description: "Verify your email, then choose a new password for your account.",
      documentTitle: "Reset password | Carbon Frontier",
    },
  };

  const $ = (id) => document.getElementById(id);
  const panels = {
    login: $("login-panel"),
    register: $("register-panel"),
    reset: $("reset-panel"),
  };

  function setMode(mode, { updateUrl = true } = {}) {
    if (!Object.prototype.hasOwnProperty.call(panels, mode)) mode = "login";

    for (const [name, panel] of Object.entries(panels)) {
      panel.hidden = name !== mode;
    }
    if (mode === "login") loadGoogleButton();
    else if (pendingGoogle) showGoogleProfile(null);

    document.querySelectorAll("[data-mode]").forEach((button) => {
      const active = button.dataset.mode === mode;
      button.classList.toggle("is-active", active);
      button.setAttribute("aria-selected", active ? "true" : "false");
    });

    const copy = MODE_COPY[mode];
    $("mode-title").textContent = copy.title;
    $("mode-description").textContent = copy.description;
    document.title = copy.documentTitle;

    if (updateUrl) {
      const url = new URL(location.href);
      if (mode === "login") url.searchParams.delete("mode");
      else url.searchParams.set("mode", mode);
      history.replaceState(null, "", `${url.pathname}${url.search}${url.hash}`);
    }
  }

  function setFeedback(element, message, kind = "") {
    element.textContent = message || "";
    element.classList.toggle("is-error", kind === "error");
    element.classList.toggle("is-success", kind === "success");
  }

  function setBusy(form, busy) {
    form.querySelectorAll("button").forEach((element) => {
      element.disabled = Boolean(busy);
    });
  }

  async function callAuth(body) {
    let lastError = new Error("The Carbon Frontier account service is unavailable.");
    for (const endpoint of ENDPOINTS) {
      try {
        const response = await fetch(endpoint, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify(body),
        });
        const payload = await response.json().catch(() => null);
        if (response.status === 404 && endpoint.startsWith("/api/")) continue;
        if (!response.ok) {
          const error = new Error(payload?.error || `Request failed (${response.status}).`);
          error.status = response.status;
          throw error;
        }
        return payload;
      } catch (error) {
        lastError = error;
        if (error?.status && error.status !== 404) break;
      }
    }
    throw lastError;
  }

  function saveSession(payload) {
    const email = String(payload?.account?.email || "").trim().toLowerCase();
    const token = String(payload?.token || "").trim();
    if (!email || !token) throw new Error("The server did not return a valid sign-in session.");
    localStorage.setItem(AUTH_STORAGE_KEY, JSON.stringify({
      email,
      name: String(payload?.account?.name || ""),
      picture: String(payload?.account?.picture || ""),
      idToken: token,
      authMethod: payload.account.authMethod === "google" ? "google" : "password",
    }));
  }

  function returnUrl() {
    const raw = new URLSearchParams(location.search).get("return") || "/wiki";
    try {
      const url = new URL(raw, location.origin);
      if (url.origin === location.origin && url.pathname.startsWith("/") && !url.pathname.startsWith("//")) {
        return `${url.pathname}${url.search}${url.hash}`;
      }
    } catch (error) {}
    return "/wiki";
  }

  function finishLogin(payload) {
    saveSession(payload);
    location.assign(returnUrl());
  }

  const googleSlot = $("google-signin");
  const googleProfile = $("google-profile-form");
  const loginFeedback = $("login-feedback");
  let googleLoading = false;
  let pendingGoogle = null;

  function loadGoogleButton() {
    if (googleLoading) return;
    googleLoading = true;
    const script = document.createElement("script");
    script.src = "https://accounts.google.com/gsi/client";
    script.async = true;
    script.onerror = () => {
      googleSlot.textContent = "Google sign-in is unavailable. Reload or sign in with email.";
      $("email-divider").hidden = true;
    };
    script.onload = () => {
      try {
        const googleId = window.google.accounts.id;
        googleId.initialize({
          client_id: document.querySelector('meta[name="google-signin-client_id"]').content,
          callback: signInWithGoogle,
          auto_select: false,
        });
        googleSlot.replaceChildren();
        googleId.renderButton(googleSlot, {
          theme: "outline", size: "large", shape: "rectangular", text: "signin_with",
          width: Math.min(400, googleSlot.clientWidth || 240),
        });
      } catch {
        script.onerror();
      }
    };
    document.head.append(script);
  }

  function showGoogleProfile(session) {
    pendingGoogle = session;
    googleSlot.hidden = $("email-divider").hidden = $("login-form").hidden = Boolean(session);
    googleProfile.hidden = !session;
    setFeedback(loginFeedback, "");
    googleProfile.reset();
    if (session) $("google-username").focus();
  }

  async function googleRequest(url, token, profile) {
    const response = await fetch(url, {
      method: profile ? "POST" : "GET",
      cache: "no-store",
      headers: { authorization: "Bearer " + token, "content-type": "application/json" },
      body: profile ? JSON.stringify(profile) : undefined,
    });
    const data = await response.json().catch(() => null);
    if (!response.ok || !data) throw new Error(data?.error || "Google sign-in failed. Please try again.");
    return data;
  }

  async function signInWithGoogle(response) {
    if (panels.login.hidden || pendingGoogle || googleSlot.inert) return;
    const token = response?.credential;
    googleSlot.inert = true;
    setBusy($("login-form"), true);
    setFeedback(loginFeedback, "Signing in with Google…");
    try {
      if (!token) throw new Error("Google didn’t return a sign-in credential. Try again.");
      // Both endpoints verify the ID token. Use the server's canonical account for linked logins.
      const [{ viewer }, profile] = await Promise.all([
        googleRequest("/api/wiki-access", token),
        googleRequest("/api/team-board?profile=1", token),
      ]);
      if (!viewer?.authenticated || !viewer.email) throw new Error("Couldn’t verify this Google account.");
      if (panels.login.hidden) return;
      const session = { token, account: { ...viewer, authMethod: "google" } };
      if (profile.username) finishLogin(session);
      else {
        showGoogleProfile(session);
        $("google-hide-email").checked = profile.hideEmail !== false;
      }
    } catch (error) {
      setFeedback(loginFeedback, error.message, "error");
    } finally {
      googleSlot.inert = false;
      setBusy($("login-form"), false);
    }
  }

  $("google-cancel").addEventListener("click", () => showGoogleProfile(null));
  googleProfile.addEventListener("submit", async event => {
    event.preventDefault();
    const session = pendingGoogle;
    if (!session) return;
    setBusy(googleProfile, true);
    setFeedback(loginFeedback, "Saving your username…");
    try {
      const result = await googleRequest("/api/team-board?profile=1", session.token, {
        username: $("google-username").value.trim(),
        hideEmail: $("google-hide-email").checked,
      });
      if (!result.username) throw new Error("Choose a username to continue.");
      if (session === pendingGoogle) finishLogin(session);
    } catch (error) {
      if (session === pendingGoogle) setFeedback(loginFeedback, error.message, "error");
    } finally {
      setBusy(googleProfile, false);
    }
  });

  document.querySelectorAll("[data-mode]").forEach((button) => {
    button.addEventListener("click", () => setMode(button.dataset.mode));
  });

  const requestedMode = new URLSearchParams(location.search).get("mode");
  setMode(Object.prototype.hasOwnProperty.call(panels, requestedMode) ? requestedMode : "login", { updateUrl: false });

  $("login-form").addEventListener("submit", async (event) => {
    event.preventDefault();
    if (googleSlot.inert || pendingGoogle) return;
    googleSlot.inert = true;
    const form = event.currentTarget;
    const feedback = $("login-feedback");
    setBusy(form, true);
    setFeedback(feedback, "Signing in...");
    try {
      const payload = await callAuth({
        action: "login",
        email: $("login-email").value,
        password: $("login-password").value,
      });
      setFeedback(feedback, "Signed in. Returning to Carbon Frontier...", "success");
      finishLogin(payload);
    } catch (error) {
      setFeedback(feedback, error.message, "error");
    } finally {
      googleSlot.inert = false;
      setBusy(form, false);
    }
  });

  async function requestRegistrationCode() {
    const form = $("register-form");
    const feedback = $("register-feedback");
    const password = $("register-password").value;
    if (password !== $("register-password-confirm").value) {
      setFeedback(feedback, "The two passwords do not match.", "error");
      return;
    }
    setBusy(form, true);
    setFeedback(feedback, "Sending verification code...");
    try {
      const payload = await callAuth({
        action: "register",
        username: $("register-username").value,
        hideEmail: $("register-hide-email").checked,
        email: $("register-email").value,
        password,
      });
      pendingRegistration = {
        email: String(payload.email || $("register-email").value).trim().toLowerCase(),
        password,
      };
      $("register-email").value = pendingRegistration.email;
      $("register-verify-box").hidden = false;
      $("register-code").focus();
      setFeedback(feedback, payload.message || "Verification code sent.", "success");
    } catch (error) {
      setFeedback(feedback, error.message, "error");
    } finally {
      setBusy(form, false);
    }
  }

  $("register-form").addEventListener("submit", async (event) => {
    event.preventDefault();
    await requestRegistrationCode();
  });

  $("register-resend").addEventListener("click", async () => {
    await requestRegistrationCode();
  });

  $("register-verify-form").addEventListener("submit", async (event) => {
    event.preventDefault();
    const form = event.currentTarget;
    const feedback = $("register-feedback");
    const email = pendingRegistration?.email || $("register-email").value;
    setBusy(form, true);
    setFeedback(feedback, "Checking verification code...");
    try {
      const payload = await callAuth({
        action: "verify_registration",
        email,
        code: $("register-code").value,
      });
      setFeedback(feedback, "Email verified. Returning to Carbon Frontier...", "success");
      finishLogin(payload);
    } catch (error) {
      setFeedback(feedback, error.message, "error");
    } finally {
      setBusy(form, false);
    }
  });

  $("reset-request-form").addEventListener("submit", async (event) => {
    event.preventDefault();
    const form = event.currentTarget;
    const feedback = $("reset-feedback");
    setBusy(form, true);
    setFeedback(feedback, "Requesting reset code...");
    try {
      const payload = await callAuth({
        action: "forgot_password",
        email: $("reset-email").value,
      });
      pendingResetEmail = String(payload.email || $("reset-email").value).trim().toLowerCase();
      $("reset-email").value = pendingResetEmail;
      $("reset-verify-box").hidden = false;
      $("reset-code").focus();
      setFeedback(feedback, payload.message || "If the account exists, a reset code was sent.", "success");
    } catch (error) {
      setFeedback(feedback, error.message, "error");
    } finally {
      setBusy(form, false);
    }
  });

  $("reset-verify-form").addEventListener("submit", async (event) => {
    event.preventDefault();
    const form = event.currentTarget;
    const feedback = $("reset-feedback");
    const password = $("reset-password").value;
    if (password !== $("reset-password-confirm").value) {
      setFeedback(feedback, "The two passwords do not match.", "error");
      return;
    }
    setBusy(form, true);
    setFeedback(feedback, "Resetting password...");
    try {
      const payload = await callAuth({
        action: "reset_password",
        email: pendingResetEmail || $("reset-email").value,
        code: $("reset-code").value,
        newPassword: password,
      });
      setFeedback(feedback, "Password reset. Returning to Carbon Frontier...", "success");
      finishLogin(payload);
    } catch (error) {
      setFeedback(feedback, error.message, "error");
    } finally {
      setBusy(form, false);
    }
  });
})();
