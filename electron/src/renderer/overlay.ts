// The overlay page: one per display. Draws the glow where the main process says, in this
// window's own points. Moving the box doesn't animate, so following a control never lags.
(() => {
  const box = document.getElementById("box") as HTMLDivElement;
  window.overlayBox.onBox(({ rect }) => {
    if (!rect) {
      box.classList.remove("visible");
      return;
    }
    box.style.left = `${rect.x}px`;
    box.style.top = `${rect.y}px`;
    box.style.width = `${rect.width}px`;
    box.style.height = `${rect.height}px`;
    box.classList.add("visible");
  });
})();
