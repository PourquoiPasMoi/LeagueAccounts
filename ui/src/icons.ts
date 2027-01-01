import {
  ArrowDownUp,
  ArrowLeft,
  ChartLine,
  Gamepad2,
  Gem,
  HardDrive,
  Lock,
  LockOpen,
  Monitor,
  Maximize,
  Minimize,
  SlidersHorizontal,
  Undo2,
  Volume2,
  VolumeX,
  Shirt,
  Swords,
  ChevronDown,
  Download,
  EyeOff,
  FolderOpen,
  Keyboard,
  LayoutGrid,
  Flame,
  Star,
  Building2,
  List,
  Upload,
  Video,
  Scissors,
  Crop,
  Film,
  Music,
  Play,
  Pause,
  SkipBack,
  SkipForward,
  Shuffle,
  Repeat,
  Repeat1,
  ListPlus,
  ListMusic,
  AudioLines,
  MonitorPlay,
  ArrowUp,
  ArrowDown,
  Newspaper,
  Sparkles,
  Mic,
  Map as MapIcon,
  Snowflake,
  Trophy,
  Bug,
  Layers,
  Boxes,
  type IconNode,
  MousePointer2,
  Pointer,
  Tag,
  CalendarDays,
  NotebookPen,
  Send,
} from "lucide";

const ICONS: Record<string, IconNode> = {
  "arrow-down-up": ArrowDownUp,
  "arrow-left": ArrowLeft,
  "chart-line": ChartLine,
  gamepad: Gamepad2,
  gem: Gem,
  lock: Lock,
  "lock-open": LockOpen,
  monitor: Monitor,
  maximize: Maximize,
  minimize: Minimize,
  sliders: SlidersHorizontal,
  undo: Undo2,
  volume: Volume2,
  "volume-x": VolumeX,
  shirt: Shirt,
  swords: Swords,
  "chevron-down": ChevronDown,
  download: Download,
  "eye-off": EyeOff,
  "folder-open": FolderOpen,
  keyboard: Keyboard,
  "layout-grid": LayoutGrid,
  flame: Flame,
  star: Star,
  building: Building2,
  list: List,
  upload: Upload,
  video: Video,
  scissors: Scissors,
  crop: Crop,
  film: Film,
  music: Music,
  play: Play,
  pause: Pause,
  "skip-back": SkipBack,
  "skip-forward": SkipForward,
  shuffle: Shuffle,
  repeat: Repeat,
  "repeat-1": Repeat1,
  "list-plus": ListPlus,
  "list-music": ListMusic,
  "audio-lines": AudioLines,
  "monitor-play": MonitorPlay,
  "arrow-up": ArrowUp,
  "arrow-down": ArrowDown,
  newspaper: Newspaper,
  sparkles: Sparkles,
  mic: Mic,
  map: MapIcon,
  snowflake: Snowflake,
  trophy: Trophy,
  bug: Bug,
  layers: Layers,
  boxes: Boxes,
  drive: HardDrive,
  "mouse-pointer": MousePointer2,
  pointer: Pointer,
  tag: Tag,
  calendar: CalendarDays,
  notes: NotebookPen,
  send: Send,
};

const attrs = (values: Record<string, string | number | undefined>): string =>
  Object.entries(values)
    .filter(([, value]) => value !== undefined)
    .map(([name, value]) => `${name}="${value}"`)
    .join(" ");

// Client masks retain their original silhouettes and take the control's state color.
const CLIENT_ICONS: Record<string, string> = {
  clock: "clock.svg", settings: "icon_settings.png", check: "check.svg",
  alert: "warning.svg", copy: "icon_copy.png", "external-link": "external-link-mask.png",
  eye: "preview.svg", info: "info-icon.svg", key: "lock.svg",
  login: "icon_next.png", minus: "icon_remove.png", more: "ellipses.svg",
  pencil: "icon_edit.png", plus: "icon_plus.png", "refresh-cw": "refresh.png",
  search: "search.png", trash: "icon_delete.png", users: "profile.svg",
  x: "control-close.png",
};

/** League's own icon artwork, with OS/utility fallbacks where no client equivalent exists. */
export function icon(name: string, size = 16): string {
  const asset = CLIENT_ICONS[name];
  if (asset) return `<span class="icon native-icon" style="width:var(--icon-size,${size}px);height:var(--icon-size,${size}px);--icon:url('/league/icons/${asset}')" aria-hidden="true"></span>`;
  const node = ICONS[name];
  if (!node) return "";
  const children = node
    .map(([tag, childAttrs]) => `<${tag} ${attrs(childAttrs as Record<string, string>)}/>`)
    .join("");
  return `<svg class="icon" xmlns="http://www.w3.org/2000/svg" width="${size}" height="${size}" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">${children}</svg>`;
}

/** Replace every `<span data-icon="name">` placeholder inside `root`. */
export function hydrateIcons(root: ParentNode = document): void {
  root.querySelectorAll<HTMLElement>("[data-icon]").forEach((element) => {
    if (element.dataset.hydrated) return;
    element.insertAdjacentHTML("afterbegin", icon(element.dataset.icon ?? ""));
    element.dataset.hydrated = "1";
  });
}
