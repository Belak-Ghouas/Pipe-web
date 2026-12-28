(() => {
  const container = document.querySelector(".google-signin");
  if (!container) return;
  const error = container.querySelector(".google-error");
  const showError = (message) => {
    error.textContent = message;
  };

  // Resolves on window load too, in case the script failed before we listened.
  const loadLibrary = () => new Promise((resolve) => {
    if (window.google?.accounts?.id) {
      resolve();
      return;
    }
    const script = document.querySelector("script[src=\"https://accounts.google.com/gsi/client\"]");
    script.addEventListener("load", resolve, {once: true});
    script.addEventListener("error", resolve, {once: true});
    window.addEventListener("load", resolve, {once: true});
  });

  async function start() {
    const library = loadLibrary();
    try {
      const response = await fetch("/api/google/challenge", {
        method: "POST",
        headers: {"Content-Type": "application/json"},
        body: "{}",
      });
      if (!response.ok) throw new Error("Google sign-in is currently unavailable.");
      const {nonce} = await response.json();
      await library;
      if (!window.google?.accounts?.id) {
        throw new Error("Google sign-in could not load. Please try again.");
      }
      window.google.accounts.id.initialize({
        client_id: container.dataset.clientId,
        nonce,
        callback: async ({credential}) => {
          try {
            const result = await fetch(`/api/google/web/${container.dataset.action}`, {
              method: "POST",
              headers: {"Content-Type": "application/json", "X-Signin-Client": "web"},
              body: JSON.stringify({credential, nonce}),
            });
            const body = await result.json();
            if (!result.ok) throw new Error(body.error?.message || "Google sign-in failed.");
            window.location.assign(body.redirect);
          } catch (failure) {
            showError(`${failure.message} Reload the page to try again.`);
          }
        },
      });
      window.google.accounts.id.renderButton(container.querySelector(".google-button"), {
        theme: "outline", size: "large", text: "continue_with",
      });
    } catch (failure) {
      showError(failure.message);
    }
  }
  start();
})();
