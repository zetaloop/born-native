export function loading(pending: Set<string>, status: (text?: string) => void) {
  let animation: ReturnType<typeof setInterval> | undefined;
  const timer = setTimeout(() => {
    if (!pending.size) return;
    const frames = "⠋⠙⠹⠸⠼⠴⠦⠧⠇⠏";
    let frame = 0;
    const draw = () => {
      status(`${frames[frame]} Loading ${[...pending].join(", ")}…`);
      frame = (frame + 1) % frames.length;
    };
    draw();
    animation = setInterval(draw, 80);
  }, 300);
  return () => {
    clearTimeout(timer);
    if (animation) {
      clearInterval(animation);
      status();
    }
  };
}
