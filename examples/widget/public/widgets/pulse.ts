import { connectWidget } from "@21id/app/widget";

interface Pulse {
  campus: string;
  today: number;
  hours: number[];
}
const OPEN: Record<string, string> = { en: "Open", ru: "Открыть", uz: "Ochish", uz_new: "Açiş", tg: "Кушодан" };
const at = (id: string) => document.getElementById(id)!;

const widget = await connectWidget<Pulse>();
const show = () => {
  document.documentElement.style.colorScheme = widget.theme;
  document.documentElement.lang = widget.lang;
  at("pulse").dataset.size = widget.size;
  at("open").textContent = OPEN[widget.lang] ?? OPEN.en!;
};
show();
widget.onChange(show);
widget.onData(({ campus, today, hours }) => {
  // textContent only: the server's text is never markup.
  at("campus").textContent = campus;
  at("today").textContent = String(today);
  const top = Math.max(...hours, 1);
  at("hours").replaceChildren(
    ...hours.map((value) => Object.assign(document.createElement("i"), { style: `height:${Math.round((value / top) * 100)}%` })),
  );
});
at("open").onclick = () => widget.open();
