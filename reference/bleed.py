# /// script
# requires-python = ">=3.11"
# dependencies = ["numpy", "opencv-python-headless"]
# ///
"""The original nopurge script, which slices with Bambu Studio instead of estimating.

    uv run reference/bleed.py model.3mf --colors "#C12E1F,#000000,#00AE42" --every 5
    uv run reference/bleed.py model.3mf --colors "#C12E1F,#000000" --compare 2,3,5

Reads an unsliced Bambu Studio project and writes <name>-bleed.3mf, a project to open,
slice and print in Bambu Studio, plus a preview image drawn from Studio's real toolpaths.
The input is never modified. Needs Bambu Studio installed on a Mac.

make_bleed() is the whole pipeline without any printing or argument parsing.
"""

import argparse
import json
import math
import re
import subprocess
import tempfile
import xml.etree.ElementTree as ET
import zipfile
from dataclasses import dataclass, field
from pathlib import Path

import cv2
import numpy as np

HERE = Path(__file__).resolve().parent
STUDIO = "/Applications/BambuStudio.app/Contents/MacOS/BambuStudio"
FILAMENT_KEYS = json.loads((HERE.parent / "src/core/filament-keys.json").read_text())
CONFIG = "Metadata/project_settings.config"
OBJECTS = "Metadata/model_settings.config"
LAYER_CHANGES = "Metadata/custom_gcode_per_layer.xml"
TOOL_CHANGE = "2"  # Bambu Studio's CustomGCode type for "change filament at layer"

# How the old colour washes out of an unpurged 0.4 mm nozzle, fitted to the calibration
# print of 2026-12-21: nothing changes for DELAY mm of filament, then most of the old
# colour clears quickly and a small remainder lingers.
DELAY, FAST, TAIL_SHARE, TAIL = 24.3, 8.5, 0.041, 49.0
MUDDY_BELOW = 40.0  # mm of filament per colour; less than this never shows a clear band


class BleedError(Exception):
    """A problem the user can act on."""


# ---------------------------------------------------------------- project files


def read_project(path):
    with zipfile.ZipFile(path) as z:
        files = {i.filename: z.read(i) for i in z.infolist() if not i.is_dir()}
    if CONFIG not in files:
        raise BleedError(f"{path} is not a Bambu Studio project. Open it in Studio and save it as a project first.")
    if not any(b"<triangle " in data for name, data in files.items() if name.endswith(".model")):
        raise BleedError(f"{path} has no model in it (a sliced .gcode.3mf?). Use the unsliced project.")
    return files


def write_project(files, path):
    with zipfile.ZipFile(path, "w", zipfile.ZIP_DEFLATED, compresslevel=1) as z:
        for name, data in files.items():
            z.writestr(name, data)


def is_painted(files):
    if any(b"paint_color=" in data for name, data in files.items() if name.endswith(".model")):
        return True
    return len(set(re.findall(rb'key="extruder" value="(\d+)"', files.get(OBJECTS, b"")))) > 1


def load_spools(config, spools):
    """Give every spool a copy of the settings of the project's first filament."""
    before = len(config["filament_colour"])
    for key in FILAMENT_KEYS:
        value = config.get(key)
        if isinstance(value, list) and value and len(value) % before == 0:
            config[key] = value[: len(value) // before] * len(spools)
    if "filament_dev_value_count" in config:  # entries look like "setting:4,4"
        entries = (entry.split(":") for entry in config["filament_dev_value_count"])
        config["filament_dev_value_count"] = [f"{key}:{','.join([n.split(',')[0]] * len(spools))}" for key, n in entries]
    if "filament_self_index" in config:
        each = len(config["filament_self_index"]) // before
        config["filament_self_index"] = [str(i + 1) for i in range(len(spools)) for _ in range(each)]
    config["filament_colour"] = config["filament_multi_colour"] = spools
    config["flush_volumes_matrix"] = ["0" if a == b else "280" for a in range(len(spools)) for b in range(len(spools))]
    config["flush_volumes_vector"] = ["140"] * 2 * len(spools)
    for key in ("different_settings_to_system", "inherits_group"):
        if key in config:
            first, filament, last = config[key][0], config[key][1], config[key][before + 1]
            config[key] = [first, *[filament] * len(spools), last]


def turn_off_purge(config):
    config["enable_prime_tower"] = "0"
    config["flush_multiplier"] = ["0"] * len(config["flush_multiplier"]) if isinstance(config["flush_multiplier"], list) else "0"
    # Studio resets any preset setting that isn't listed here when it opens the project.
    different = config.setdefault("different_settings_to_system", [""] * (len(config["filament_colour"]) + 2))
    changed = [k for k in different[0].split(";") if k]
    different[0] = ";".join(sorted({*changed, "enable_prime_tower"}))


def set_layer_changes(files, plate, changes, colours):
    """changes: [(top_z, filament index)]. Keeps other plates, and pauses on this one."""
    root = ET.fromstring(files[LAYER_CHANGES]) if LAYER_CHANGES in files else ET.Element("custom_gcodes_per_layer")
    node = next((p for p in root.findall("plate") if p.find("plate_info").get("id") == str(plate)), None)
    if node is None:
        node = ET.SubElement(root, "plate")
        ET.SubElement(node, "plate_info", id=str(plate))
    kept = [l for l in node.findall("layer") if l.get("type") != TOOL_CHANGE]
    for child in node.findall("layer") + node.findall("mode"):
        node.remove(child)
    for z, f in changes:
        kept.append(ET.Element("layer", top_z=f"{z:g}", type=TOOL_CHANGE, extruder=str(f + 1),
                               color=colours[f], extra="", gcode="tool_change"))
    node.extend(sorted(kept, key=lambda l: float(l.get("top_z"))))
    ET.SubElement(node, "mode", value="MultiAsSingle")
    files[LAYER_CHANGES] = ET.tostring(root, encoding="utf-8", xml_declaration=True)


# ---------------------------------------------------------------- slicing and G-code


@dataclass
class Toolpath:
    points: np.ndarray  # visible surface: x, y, z, mm of filament used so far
    layers: list        # (top z, mm of filament used when the layer starts)
    tools: list         # (mm of filament used, filament index), first entry at 0
    total: float        # mm of filament in the print
    seconds: int        # Studio's time estimate
    declared: list      # filament indices listed for the AMS
    has_tower: bool


def slice_project(files, plate, studio=STUDIO):
    if not Path(studio).exists():
        raise BleedError(f"Bambu Studio not found at {studio}")
    with tempfile.TemporaryDirectory(prefix="bleed-") as tmp:
        write_project(files, f"{tmp}/in.3mf")
        run = subprocess.run(
            [studio, "--datadir", f"{tmp}/data", "--debug", "1", "--slice", str(plate),
             "--outputdir", tmp, "--export-3mf", "out.gcode.3mf", f"{tmp}/in.3mf"],
            capture_output=True, text=True, timeout=900,
        )
        if not Path(f"{tmp}/out.gcode.3mf").exists():
            raise BleedError("Bambu Studio could not slice this model:\n" + (run.stdout + run.stderr)[-1500:])
        with zipfile.ZipFile(f"{tmp}/out.gcode.3mf") as z:
            return parse_gcode(z.read(f"Metadata/plate_{plate}.gcode").decode("utf-8", "replace"),
                               z.read("Metadata/slice_info.config").decode("utf-8"))


def trace(line, x, y, nx, ny, words):
    """Sample a G1/G2/G3 move about every 0.12 mm; returns xs, ys and the fraction along the move."""
    if line[1] == "1":
        n = max(1, int(math.hypot(nx - x, ny - y) / 0.12))
        t = (np.arange(n) + 0.5) / n
        return x + t * (nx - x), y + t * (ny - y), t
    cx, cy = x + words.get("I", 0.0), y + words.get("J", 0.0)
    r, start = math.hypot(x - cx, y - cy), math.atan2(y - cy, x - cx)
    sweep = math.atan2(ny - cy, nx - cx) - start
    if line[1] == "3" and sweep <= 0:
        sweep += 2 * math.pi
    if line[1] == "2" and sweep >= 0:
        sweep -= 2 * math.pi
    n = max(1, int(abs(sweep) * r / 0.12))
    t = (np.arange(n) + 0.5) / n
    return cx + r * np.cos(start + sweep * t), cy + r * np.sin(start + sweep * t), t


def parse_gcode(gcode, slice_info):
    word, tool = re.compile(r"([XYEIJ])(-?[\d.]+)"), re.compile(r"\s*T(\d+)\s*(?:;.*)?$")
    x = y = z = used = 0.0
    feature, printing, tower = "", False, False
    points, layers, tools = [], [], []
    for line in gcode.split("\n"):
        if line.startswith(";"):
            if line.startswith("; Z_HEIGHT:"):
                z, printing = float(line.split(":")[1]), True
                layers.append((z, used))
            elif line.startswith("; FEATURE:"):
                feature = line[10:].strip()
                tower |= feature == "Prime tower"
            continue
        if line[:3] in ("G1 ", "G2 ", "G3 "):
            words = {k: float(v) for k, v in word.findall(line.split(";")[0])}
            nx, ny, e = words.get("X", x), words.get("Y", y), words.get("E", 0.0)
            if printing and e > 0 and ("X" in words or "Y" in words):
                if feature in ("Outer wall", "Overhang wall", "Top surface", "Bridge"):
                    xs, ys, t = trace(line, x, y, nx, ny, words)
                    points.append(np.stack([xs, ys, np.full(len(t), z), used + t * e], 1))
                used += e
            x, y = nx, ny
        elif (m := tool.match(line)) and int(m[1]) < 100:
            if not tools or tools[-1][1] != int(m[1]):
                tools.append((used, int(m[1])))
    return Toolpath(
        np.concatenate(points), layers, tools, used,
        int(re.search(r'key="prediction" value="(\d+)"', slice_info)[1]),
        sorted(int(i) - 1 for i in re.findall(r'<filament id="(\d+)"', slice_info)),
        tower,
    )


# ---------------------------------------------------------------- choosing where to change colour


def plan_changes(path, order, every=None, spacing=None):
    """[(layer index, filament index)], cycling through `order` after its first colour."""
    changes, last = [], 0
    for i, (_, used) in enumerate(path.layers):
        due = i - last >= every if every else used - path.layers[last][1] >= spacing
        if i and due:
            changes.append((i, order[(len(changes) + 1) % len(order)]))
            last = i
    return changes


def as_tools(path, first, changes):
    return [(0.0, first)] + [(path.layers[i][1], f) for i, f in changes]


def filament_per_colour(path, changes):
    """Typical mm of filament between colour changes."""
    marks = [0.0] + [path.layers[i][1] for i, _ in changes] + [path.total]
    return float(np.median(np.diff(marks)))


# ---------------------------------------------------------------- predicting the look


def to_linear(c):
    return np.where(c <= 0.04045, c / 12.92, ((c + 0.055) / 1.055) ** 2.4)


def to_srgb(c):
    c = np.clip(c, 0, 1)
    return np.where(c <= 0.0031308, c * 12.92, 1.055 * np.maximum(c, 1e-9) ** (1 / 2.4) - 0.055)


def old_colour_left(mm):
    u = np.maximum(mm - DELAY, 0)
    return (1 - TAIL_SHARE) * np.exp(-u / FAST) + TAIL_SHARE * np.exp(-u / TAIL)


def predict_colours(used, tools, colours):
    """Linear RGB of the plastic leaving the nozzle at each `used` position.

    Pigments mix by Kubelka-Munk absorption, not by averaging RGB: a trace of black
    darkens white far more than a trace of white lightens black.
    """
    rgb = np.array([[int(c[i:i + 2], 16) for i in (1, 3, 5)] for c in colours]) / 255
    reflect = np.clip(to_linear(rgb), 0.025, 0.88)
    absorb = (1 - reflect) ** 2 / (2 * reflect)
    arrived = [np.ones(len(used))] + [np.where(used >= s, 1 - old_colour_left(used - s), 0) for s, _ in tools[1:]]
    arrived.append(np.zeros(len(used)))
    mix = sum((arrived[i] - arrived[i + 1])[:, None] * absorb[f] for i, (_, f) in enumerate(tools))
    return 1 + mix - np.sqrt(mix * mix + 2 * mix)


def render(points, rgb, turn=90, tilt=40, width=1100):
    """Orthographic view of the coloured surface as an 8-bit BGR image."""
    a, e = np.radians(turn), np.radians(tilt)
    x, y = (points[:, :2] - (points[:, :2].min(0) + points[:, :2].max(0)) / 2).T
    z = points[:, 2]
    across, away = x * np.cos(a) - y * np.sin(a), x * np.sin(a) + y * np.cos(a)
    up, near = away * np.sin(e) + z * np.cos(e), z * np.sin(e) - away * np.cos(e)
    scale = min((width - 40) / np.ptp(across), 18)
    col = ((across - across.min()) * scale + 20).astype(int)
    row = ((up.max() - up) * scale + 20).astype(int)
    h, w = row.max() + 21, col.max() + 21
    depth, owner = np.full(h * w, -np.inf), np.full(h * w, -1)
    reach = max(1, math.ceil(scale * 0.13))
    for dy in range(-reach, reach + 1):
        for dx in range(-reach, reach + 1):
            px = (row + dy) * w + col + dx
            d = near - 0.02 * (abs(dy) + abs(dx))
            np.maximum.at(depth, px, d)
            hit = np.flatnonzero(depth[px] == d)
            owner[px[hit]] = hit
    seen = (owner >= 0).reshape(h, w)
    depth = np.where(seen, depth.reshape(h, w), near.min()).astype(np.float32)
    smooth = cv2.GaussianBlur(depth, (0, 0), 1.5)
    gx, gy = (cv2.Sobel(smooth, cv2.CV_32F, *d, ksize=3) / 8 * scale for d in ((1, 0), (0, 1)))
    light = np.clip((1 + 0.35 * gx + 0.35 * gy) / np.sqrt(1 + gx**2 + gy**2), 0.4, 1.15)
    image = np.where(seen[..., None], rgb[owner].reshape(h, w, 3) * light[..., None], to_linear(np.array(0.72)))
    return (to_srgb(image) * 255)[..., ::-1].astype(np.uint8)


def label(image, text):
    bar = np.full((34, image.shape[1], 3), 40, np.uint8)
    cv2.putText(bar, text, (12, 23), cv2.FONT_HERSHEY_SIMPLEX, 0.55, (240, 240, 240), 1, cv2.LINE_AA)
    return np.vstack([bar, image])


def stack(images):
    w = max(i.shape[1] for i in images)
    return np.vstack([cv2.copyMakeBorder(i, 0, 8, 0, w - i.shape[1], cv2.BORDER_CONSTANT, value=(184, 184, 184)) for i in images])


def preview(path, tools, colours, views=((90, 40), (270, 40), (90, 85))):
    rgb = predict_colours(path.points[:, 3], tools, colours)
    return stack([render(path.points, rgb, turn, tilt) for turn, tilt in views])


# ---------------------------------------------------------------- the pipeline


@dataclass
class Result:
    files: dict
    path: Toolpath
    colours: list
    changes: list = field(default_factory=list)
    per_colour: float = 0.0
    plain_seconds: int = 0


def pick_colours(cycle):
    """Spools in the order they first appear, and the cycle as indices into them."""
    cycle = [c.strip().upper() for c in cycle]
    if not all(re.fullmatch(r"#[0-9A-F]{6}", c) for c in cycle):
        raise BleedError("Give colours as hex codes, e.g. '#C12E1F,#000000'.")
    if len(cycle) < 2 or any(a == b for a, b in zip(cycle, cycle[1:] + cycle[:1])):
        raise BleedError("Give at least two colours, with no colour following itself (the last is followed by the first).")
    spools = list(dict.fromkeys(cycle))
    return spools, [spools.index(c) for c in cycle]


def prepare(files, spools):
    """A copy of the project with one filament per spool and purging off."""
    files, config = dict(files), json.loads(files[CONFIG])
    if config.get("print_sequence") == "by object":
        raise BleedError("This project prints one object at a time. Set the print sequence to 'By layer' in Studio.")
    load_spools(config, spools)
    turn_off_purge(config)
    files[CONFIG] = json.dumps(config, indent=4).encode()
    files[OBJECTS] = re.sub(rb'(?<=key="extruder" value=")\d+', b"1", files[OBJECTS])
    return files


def make_bleed(files, cycle, every=None, spacing=80.0, plate=1):
    if is_painted(files):
        # Layer changes only apply to one-colour prints, and the painting already provides the swaps.
        files, config = dict(files), json.loads(files[CONFIG])
        turn_off_purge(config)
        files[CONFIG] = json.dumps(config, indent=4).encode()
        return Result(files, slice_project(files, plate), config["filament_colour"])

    colours, order = pick_colours(cycle)
    files = prepare(files, colours)
    set_layer_changes(files, plate, [], colours)
    plain = slice_project(files, plate)
    changes = plan_changes(plain, order, every, spacing)
    if not changes:
        raise BleedError(f"The whole print only uses {plain.total:.0f} mm of filament. Use a smaller spacing or a bigger model.")
    set_layer_changes(files, plate, [(plain.layers[i][0], f) for i, f in changes], colours)
    path = slice_project(files, plate)
    check(path, as_tools(plain, order[0], changes))
    return Result(files, path, colours, changes, filament_per_colour(plain, changes), plain.seconds)


def check(path, expected):
    """Make sure Studio really produced the colour changes that were asked for."""
    got = [(round(used), f) for used, f in path.tools]
    want = [(round(used), f) for used, f in expected]
    if len(got) != len(want) or any(a[1] != b[1] or abs(a[0] - b[0]) > 2 for a, b in zip(got, want)):
        raise BleedError(f"Studio sliced different colour changes than planned.\nplanned {want}\nsliced  {got}")
    if path.declared != sorted({f for _, f in want}):
        raise BleedError(f"Filaments missing from the AMS list: {path.declared}")
    if path.has_tower:
        raise BleedError("Studio still added a prime tower.")


def main():
    parser = argparse.ArgumentParser(description="Give a 3D model the no-purge colour-bleed texture.")
    parser.add_argument("model", type=Path, help="unsliced Bambu Studio project (.3mf)")
    parser.add_argument("--every", type=int, help="change colour every N layers")
    parser.add_argument("--spacing", type=float, default=80.0, help="or: mm of filament per colour (default 80)")
    parser.add_argument("--colors", type=lambda s: s.split(","), default=["#000000", "#FFFFFF"], help="order to cycle through, e.g. '#C12E1F,#000000' (default: black, white)")
    parser.add_argument("--compare", type=lambda s: [int(n) for n in s.split(",")], help="only preview these layer counts, e.g. 2,3,5")
    parser.add_argument("--plate", type=int, default=1)
    parser.add_argument("--out", type=Path, default=Path.cwd(), help="output folder (default: here)")
    args = parser.parse_args()
    if (args.every is not None and args.every < 1) or args.spacing <= 0 or min(args.compare or [1]) < 1:
        parser.error("spacing and layer counts must be positive")

    try:
        files = read_project(args.model)
        image_path = args.out / f"{args.model.stem}-bleed.png"
        if args.compare:
            if is_painted(files):
                raise BleedError("--compare is for one-colour models; this one is already painted.")
            colours, order = pick_colours(args.colors)
            files = prepare(files, colours)
            path, rows = slice_project(files, args.plate), []
            for n in args.compare:
                changes = plan_changes(path, order, every=n)
                text = f"every {n} layers: {len(changes)} colour changes, {filament_per_colour(path, changes):.0f} mm per colour"
                rows.append(label(preview(path, as_tools(path, order[0], changes), colours, [(90, 40)]), text))
            image_path = args.out / f"{args.model.stem}-compare.png"
            cv2.imwrite(str(image_path), stack(rows))
            print(f"Preview: {image_path}")
            return

        result = make_bleed(files, args.colors, args.every, args.spacing, args.plate)
        project_path = args.out / f"{args.model.stem}-bleed.3mf"
        write_project(result.files, project_path)
        cv2.imwrite(str(image_path), preview(result.path, result.path.tools, result.colours))
    except BleedError as error:
        parser.exit(1, f"{error}\n")

    print(f"Project: {project_path}\nPreview: {image_path}")
    print(f"{len(result.path.tools) - 1} colour changes, about {result.path.seconds // 60} min"
          + (f" ({result.plain_seconds // 60} min in one colour)" if result.changes else ""))
    if result.changes:
        print(f"Each colour gets about {result.per_colour:.0f} mm of filament")
        if result.per_colour < MUDDY_BELOW:
            print(f"Warning: under {MUDDY_BELOW:.0f} mm the colours mostly blend to mud. Use a larger spacing.")
    else:
        print("This model is already painted, so its colours were kept and only the purge was turned off.")
    print("Filaments: " + ", ".join(f"{f + 1} = {result.colours[f]}" for f in result.path.declared))


if __name__ == "__main__":
    main()
