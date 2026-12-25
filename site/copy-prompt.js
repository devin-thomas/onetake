// Copies the agent prompt. Says it was copied only once the browser has written it.
(() => {
  const prompt = document.getElementById("prompt");
  const button = document.getElementById("copy");
  const status = document.getElementById("copy-status");
  button.hidden = false;
  button.addEventListener("click", async () => {
    try {
      await navigator.clipboard.writeText(prompt.value);
      status.textContent = "Prompt copied. Paste it into your agent.";
    } catch {
      prompt.focus();
      prompt.select();
      status.textContent = "Your browser didn’t allow copying. The prompt is selected, so you can copy it yourself.";
    }
  });
})();
