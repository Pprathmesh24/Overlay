// The drawing page: one per display while the person draws around what they mean. It draws the
// stroke as the mouse moves and sends it when the mouse is let go (or the key, when holding
// ⌃⌥D). Afterwards it shows the finished loop, still. Points are this window's own.
(() => {
  type Point = { x: number; y: number };
  const canvas = document.getElementById("canvas") as HTMLCanvasElement;
  const hint = document.getElementById("hint") as HTMLParagraphElement;
  const context = canvas.getContext("2d")!;
  const BLUE = "64, 156, 255";
  let mode: "idle" | "draw" | "show" = "idle";
  let stroke: Point[] = [];
  let drawing = false;
  let shown: { points: Point[]; closed: boolean } | null = null;

  function resize(): void {
    const scale = window.devicePixelRatio || 1;
    canvas.width = Math.round(window.innerWidth * scale);
    canvas.height = Math.round(window.innerHeight * scale);
    context.setTransform(scale, 0, 0, scale, 0, 0);
    paint();
  }

  /** A smooth line through the points: curves through each midpoint. */
  function trace(points: Point[], closed: boolean): void {
    if (points.length < 2) return;
    context.beginPath();
    context.moveTo(points[0]!.x, points[0]!.y);
    for (let index = 1; index < points.length - 1; index += 1) {
      const point = points[index]!;
      const next = points[index + 1]!;
      context.quadraticCurveTo(point.x, point.y, (point.x + next.x) / 2, (point.y + next.y) / 2);
    }
    const last = points.at(-1)!;
    context.lineTo(last.x, last.y);
    if (closed) context.closePath();
  }

  function paint(): void {
    context.clearRect(0, 0, window.innerWidth, window.innerHeight);
    const points = mode === "show" && shown ? shown.points : stroke;
    const closed = mode === "show" && shown ? shown.closed : false;
    if (points.length < 2) return;
    context.lineCap = "round";
    context.lineJoin = "round";
    // The glow, then the line.
    context.shadowColor = `rgba(${BLUE}, 0.7)`;
    context.shadowBlur = 14;
    context.strokeStyle = `rgba(${BLUE}, 0.35)`;
    context.lineWidth = 9;
    trace(points, closed);
    context.stroke();
    context.shadowBlur = 4;
    context.strokeStyle = `rgba(${BLUE}, 0.95)`;
    context.lineWidth = 3;
    trace(points, closed);
    context.stroke();
    context.shadowBlur = 0;
  }

  function send(): void {
    const points = stroke;
    drawing = false;
    window.overlayDraw.send({ type: "stroke", points });
  }

  window.addEventListener("resize", resize);
  // ⌃-click is a right click on a Mac: while holding ⌃⌥D it must still draw.
  window.addEventListener("contextmenu", (event) => event.preventDefault());
  window.addEventListener("pointerdown", (event) => {
    if (mode !== "draw") return;
    event.preventDefault();
    try {
      canvas.setPointerCapture(event.pointerId);
    } catch {
      // Captured or not, the stroke is drawn from the window's events.
    }
    drawing = true;
    stroke = [{ x: event.clientX, y: event.clientY }];
    hint.classList.remove("shown");
    paint();
  });
  window.addEventListener("pointermove", (event) => {
    if (mode !== "draw" || !drawing) return;
    for (const sample of event.getCoalescedEvents?.() ?? [event]) stroke.push({ x: sample.clientX, y: sample.clientY });
    paint();
  });
  const end = () => {
    if (mode === "draw" && drawing) send();
  };
  window.addEventListener("pointerup", end);
  window.addEventListener("pointercancel", end);
  window.addEventListener("keydown", (event) => {
    if (event.key === "Escape" && mode === "draw") window.overlayDraw.send({ type: "cancel" });
  });

  window.overlayDraw.onCommand((command) => {
    switch (command.type) {
      case "draw":
        mode = "draw";
        stroke = [];
        drawing = false;
        shown = null;
        document.body.classList.add("drawing");
        hint.classList.add("shown");
        break;
      case "finish":
        // The key went up mid-stroke: what's drawn so far is the loop. With nothing drawn here,
        // an empty stroke says so.
        if (mode === "draw") send();
        break;
      case "show":
        mode = "show";
        drawing = false;
        stroke = [];
        shown = { points: command.points, closed: command.closed };
        document.body.classList.remove("drawing");
        hint.classList.remove("shown");
        break;
    }
    paint();
  });
  resize();
})();
