"""
Download and extract an unencrypted MPEG-DASH STPP/TTML subtitle track.

Example:
    python extract_dash_subtitles.py \
        "https://example.com/path/single.mpd" \
        --language da \
        --output subtitles

Optional authentication:
    --cookie "session=abc123; other=value"
    --header "Authorization: Bearer TOKEN"
    --header "Referer: https://example.com/"

Requirements:
    pip install requests
"""

from __future__ import annotations

import argparse
import html
import re
import sys
from dataclasses import dataclass
from pathlib import Path
from typing import Iterable
from urllib.parse import urljoin
import xml.etree.ElementTree as ET

import requests


DASH_NS = "urn:mpeg:dash:schema:mpd:2011"
NS = {"mpd": DASH_NS}


@dataclass
class SubtitleTrack:
    language: str
    representation_id: str
    initialization_template: str
    media_template: str
    times: list[int]
    base_url: str


def parse_headers(values: list[str]) -> dict[str, str]:
    headers: dict[str, str] = {}
    for value in values:
        if ":" not in value:
            raise ValueError(f"Invalid header {value!r}; expected 'Name: value'")
        name, header_value = value.split(":", 1)
        headers[name.strip()] = header_value.strip()
    return headers


def local_name(tag: str) -> str:
    return tag.rsplit("}", 1)[-1]


def child_base_url(element: ET.Element, inherited: str) -> str:
    for child in element:
        if local_name(child.tag) == "BaseURL" and child.text:
            return urljoin(inherited, child.text.strip())
    return inherited


def expand_segment_timeline(segment_template: ET.Element) -> list[int]:
    timeline = segment_template.find("mpd:SegmentTimeline", NS)
    if timeline is None:
        raise RuntimeError("Subtitle SegmentTemplate has no SegmentTimeline")

    times: list[int] = []
    current_time: int | None = None

    entries = list(timeline.findall("mpd:S", NS))
    for index, entry in enumerate(entries):
        duration = int(entry.attrib["d"])
        repeat = int(entry.attrib.get("r", "0"))

        if "t" in entry.attrib:
            current_time = int(entry.attrib["t"])
        elif current_time is None:
            current_time = 0

        if repeat < 0:
            if index + 1 >= len(entries) or "t" not in entries[index + 1].attrib:
                raise RuntimeError("Cannot expand open-ended SegmentTimeline repeat")
            next_start = int(entries[index + 1].attrib["t"])
            repeat = max(0, (next_start - current_time) // duration - 1)

        for _ in range(repeat + 1):
            times.append(current_time)
            current_time += duration

    return times


def find_subtitle_tracks(root: ET.Element, mpd_url: str) -> list[SubtitleTrack]:
    document_base = child_base_url(root, mpd_url)
    tracks: list[SubtitleTrack] = []

    for period in root.findall("mpd:Period", NS):
        period_base = child_base_url(period, document_base)

        for adaptation in period.findall("mpd:AdaptationSet", NS):
            content_type = adaptation.attrib.get("contentType", "")
            mime_type = adaptation.attrib.get("mimeType", "")
            if content_type != "text" and not mime_type.startswith(("application/", "text/")):
                continue

            adaptation_base = child_base_url(adaptation, period_base)
            language = adaptation.attrib.get("lang", "und")

            adaptation_template = adaptation.find("mpd:SegmentTemplate", NS)

            for representation in adaptation.findall("mpd:Representation", NS):
                representation_id = representation.attrib.get("id")
                if not representation_id:
                    continue

                codecs = representation.attrib.get("codecs", adaptation.attrib.get("codecs", ""))
                if "stpp" not in codecs.lower() and "ttml" not in codecs.lower():
                    continue

                representation_base = child_base_url(representation, adaptation_base)
                segment_template = representation.find("mpd:SegmentTemplate", NS)
                if segment_template is None:
                    segment_template = adaptation_template
                if segment_template is None:
                    continue

                initialization = segment_template.attrib.get("initialization")
                media = segment_template.attrib.get("media")
                if not initialization or not media:
                    continue

                tracks.append(
                    SubtitleTrack(
                        language=language,
                        representation_id=representation_id,
                        initialization_template=initialization,
                        media_template=media,
                        times=expand_segment_timeline(segment_template),
                        base_url=representation_base,
                    )
                )

    return tracks


def substitute_template(template: str, representation_id: str, time_value: int | None = None) -> str:
    result = template.replace("$RepresentationID$", representation_id)
    if time_value is not None:
        result = result.replace("$Time$", str(time_value))
    return result.replace("$$", "$")


def download(session: requests.Session, url: str, destination: Path) -> bytes:
    response = session.get(url, timeout=45)
    response.raise_for_status()
    destination.write_bytes(response.content)
    return response.content


def extract_ttml_document(data: bytes) -> str | None:
    """
    STPP samples normally contain a complete TTML XML document inside the MP4 mdat box.
    This deliberately scans for the XML document rather than attempting a full ISO-BMFF parse.
    """
    starts = [
        data.find(b"<?xml"),
        data.find(b"<tt"),
        data.find(b"<tt:tt"),
    ]
    starts = [position for position in starts if position >= 0]
    if not starts:
        return None

    start = min(starts)
    end_candidates = []

    for closing in (b"</tt>", b"</tt:tt>"):
        position = data.find(closing, start)
        if position >= 0:
            end_candidates.append(position + len(closing))

    if not end_candidates:
        return None

    end = min(end_candidates)
    return data[start:end].decode("utf-8", errors="replace")


_TIME_RE = re.compile(
    r"^(?:(?P<h>\d+):)?(?P<m>\d{1,2}):(?P<s>\d{1,2}(?:\.\d+)?)$"
)


def parse_ttml_time(value: str) -> float:
    value = value.strip()

    if value.endswith("ms"):
        return float(value[:-2]) / 1000.0
    if value.endswith("s"):
        return float(value[:-1])
    if value.endswith("m"):
        return float(value[:-1]) * 60.0
    if value.endswith("h"):
        return float(value[:-1]) * 3600.0

    match = _TIME_RE.match(value)
    if not match:
        raise ValueError(f"Unsupported TTML timestamp: {value}")

    hours = int(match.group("h") or 0)
    minutes = int(match.group("m"))
    seconds = float(match.group("s"))
    return hours * 3600 + minutes * 60 + seconds


def format_srt_time(seconds: float) -> str:
    milliseconds = max(0, round(seconds * 1000))
    hours, milliseconds = divmod(milliseconds, 3_600_000)
    minutes, milliseconds = divmod(milliseconds, 60_000)
    secs, milliseconds = divmod(milliseconds, 1_000)
    return f"{hours:02d}:{minutes:02d}:{secs:02d},{milliseconds:03d}"


def element_text(element: ET.Element) -> str:
    parts: list[str] = []

    def walk(node: ET.Element) -> None:
        if node.text:
            parts.append(node.text)
        for child in node:
            if local_name(child.tag) == "br":
                parts.append("\n")
            walk(child)
            if child.tail:
                parts.append(child.tail)

    walk(element)
    text = html.unescape("".join(parts))
    lines = [" ".join(line.split()) for line in text.splitlines()]
    return "\n".join(line for line in lines if line).strip()


def ttml_to_cues(documents: Iterable[str]) -> list[tuple[float, float, str]]:
    cues: list[tuple[float, float, str]] = []

    for xml_text in documents:
        try:
            root = ET.fromstring(xml_text)
        except ET.ParseError:
            continue

        for paragraph in root.iter():
            if local_name(paragraph.tag) != "p":
                continue

            begin_value = paragraph.attrib.get("begin")
            end_value = paragraph.attrib.get("end")
            duration_value = paragraph.attrib.get("dur")
            if not begin_value:
                continue

            try:
                begin = parse_ttml_time(begin_value)
                if end_value:
                    end = parse_ttml_time(end_value)
                elif duration_value:
                    end = begin + parse_ttml_time(duration_value)
                else:
                    continue
            except ValueError:
                continue

            text = element_text(paragraph)
            if text:
                cues.append((begin, end, text))

    # Remove exact duplicates while preserving chronological order.
    unique = sorted(set(cues), key=lambda cue: (cue[0], cue[1], cue[2]))
    return unique


def write_srt(cues: list[tuple[float, float, str]], destination: Path) -> None:
    with destination.open("w", encoding="utf-8") as handle:
        for index, (begin, end, text) in enumerate(cues, start=1):
            handle.write(f"{index}\n")
            handle.write(f"{format_srt_time(begin)} --> {format_srt_time(end)}\n")
            handle.write(f"{text}\n\n")


def main() -> int:
    parser = argparse.ArgumentParser(
        description="Download and extract an unencrypted DASH STPP/TTML subtitle track."
    )
    parser.add_argument("mpd_url", help="Full URL of single.mpd")
    parser.add_argument("--language", default="da", help="Subtitle language, default: da")
    parser.add_argument("--output", default="subtitles", help="Output directory")
    parser.add_argument(
        "--header",
        action="append",
        default=[],
        help="Extra HTTP header, e.g. 'Referer: https://example.com/'",
    )
    parser.add_argument(
        "--cookie",
        help="Cookie header copied from your authenticated browser session",
    )
    args = parser.parse_args()

    output_dir = Path(args.output)
    segment_dir = output_dir / "segments"
    ttml_dir = output_dir / "ttml"
    segment_dir.mkdir(parents=True, exist_ok=True)
    ttml_dir.mkdir(parents=True, exist_ok=True)

    session = requests.Session()
    session.headers.update(parse_headers(args.header))
    if args.cookie:
        session.headers["Cookie"] = args.cookie

    print(f"Fetching MPD: {args.mpd_url}")
    response = session.get(args.mpd_url, timeout=45)
    response.raise_for_status()

    try:
        root = ET.fromstring(response.content)
    except ET.ParseError as error:
        raise RuntimeError(f"The MPD is not valid XML: {error}") from error

    tracks = find_subtitle_tracks(root, args.mpd_url)
    matching = [track for track in tracks if track.language.lower() == args.language.lower()]

    if not matching:
        available = ", ".join(
            f"{track.language}:{track.representation_id}" for track in tracks
        ) or "none"
        raise RuntimeError(
            f"No STPP/TTML track for language {args.language!r}. Available: {available}"
        )

    track = matching[0]
    print(
        f"Using {track.language} track {track.representation_id} "
        f"with {len(track.times)} media segments"
    )

    init_relative = substitute_template(
        track.initialization_template, track.representation_id
    )
    init_url = urljoin(track.base_url, init_relative)
    print(f"Downloading initialization segment: {init_url}")
    download(session, init_url, segment_dir / Path(init_relative).name)

    documents: list[str] = []
    combined_path = output_dir / "subtitles_fragmented.mp4"

    with combined_path.open("wb") as combined:
        combined.write((segment_dir / Path(init_relative).name).read_bytes())

        for position, time_value in enumerate(track.times, start=1):
            relative = substitute_template(
                track.media_template, track.representation_id, time_value
            )
            url = urljoin(track.base_url, relative)
            destination = segment_dir / Path(relative).name

            print(f"[{position}/{len(track.times)}] {url}")
            data = download(session, url, destination)
            combined.write(data)

            xml_text = extract_ttml_document(data)
            if xml_text:
                ttml_path = ttml_dir / f"{time_value}.ttml"
                ttml_path.write_text(xml_text, encoding="utf-8")
                documents.append(xml_text)
            else:
                print(
                    f"  Warning: no readable TTML XML found in {destination.name}",
                    file=sys.stderr,
                )

    cues = ttml_to_cues(documents)
    srt_path = output_dir / "subtitles.srt"
    write_srt(cues, srt_path)

    print()
    print(f"Downloaded segments: {segment_dir}")
    print(f"Extracted TTML files: {ttml_dir}")
    print(f"Combined fragmented MP4: {combined_path}")
    print(f"SRT cues written: {len(cues)}")
    print(f"SRT file: {srt_path}")

    if not documents:
        print(
            "\nNo TTML documents were extracted. The segments may use a different "
            "sample layout, require authentication headers, or be encrypted.",
            file=sys.stderr,
        )
        return 2

    return 0


if __name__ == "__main__":
    try:
        raise SystemExit(main())
    except requests.HTTPError as error:
        print(f"HTTP error: {error}", file=sys.stderr)
        raise SystemExit(1)
    except (OSError, RuntimeError, ValueError) as error:
        print(f"Error: {error}", file=sys.stderr)
        raise SystemExit(1)