/** Terminal styling. Used only when a person is watching; scripts get plain text. */

export interface Terminal {
  input: {
    setRawMode(raw: boolean): unknown;
    on(event: "data", listener: (data: Buffer | string) => void): unknown;
    off(event: "data", listener: (data: Buffer | string) => void): unknown;
    resume(): unknown;
    pause(): unknown;
  };
  output: {
    write(text: string): unknown;
    readonly columns?: number;
    readonly rows?: number;
    on(event: "resize", listener: () => void): unknown;
    off(event: "resize", listener: () => void): unknown;
  };
}

/** No colour, animation or menu for scripts, CI, NO_COLOR, dumb terminals and --json. */
export const plain = (env: Record<string, string | undefined>, json: boolean) =>
  json || Boolean(env.NO_COLOR) || (Boolean(env.CI) && env.CI !== "false" && env.CI !== "0") || env.TERM === "dumb";

const sgr = (on: number, off: number) => (text: string) => `\x1b[${on}m${text}\x1b[${off}m`;
/** The terminal's own 16 colours, so they read well on light and dark backgrounds. */
export const paint = {
  bold: sgr(1, 22),
  dim: sgr(2, 22),
  inverse: sgr(7, 27),
  red: sgr(31, 39),
  green: sgr(32, 39),
  cyan: sgr(36, 39),
};

const FRAMES = "⠋⠙⠹⠸⠼⠴⠦⠧⠇⠏";

/** One status line that is erased before anything else is printed. */
export function spinner(write: (text: string) => unknown, interval = 80) {
  let timer: ReturnType<typeof setInterval> | undefined;
  const stop = () => {
    if (!timer) return;
    clearInterval(timer);
    timer = undefined;
    write("\r\x1b[2K");
  };
  return {
    stop,
    start(label: string) {
      stop();
      let frame = 0;
      const draw = () => write(`\r\x1b[2K${paint.cyan(FRAMES[frame++ % FRAMES.length]!)} ${label}…`);
      draw();
      timer = setInterval(draw, interval);
    },
  };
}
