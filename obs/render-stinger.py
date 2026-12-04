"""Regenerate the bundled 60 fps transparent OBS stinger with Pillow and FFmpeg."""

import argparse
from pathlib import Path
from subprocess import Popen

from PIL import Image, ImageDraw, ImageFont, ImageOps


WIDTH, HEIGHT = 1920, 1080
SIZE = WIDTH, HEIGHT
FPS = 60
SLOPE = WIDTH * 0.18


def smooth(value):
    value = max(0, min(value, 1))
    return value * value * (3 - 2 * value)


def edge(draw, point, color):
    draw.polygon([(-1, 0), (point, 0), (point - SLOPE, HEIGHT), (-1, HEIGHT)], fill=color)


def artwork(font_path):
    panorama = Path(__file__).resolve().parents[1] / 'dist' / 'cup-arena.webp'
    scene = ImageOps.fit(Image.open(panorama).convert('RGB'), SIZE, method=Image.Resampling.LANCZOS)
    slate = Image.blend(scene, Image.new('RGB', SIZE, '#0b263b'), .64)
    face = ImageDraw.Draw(slate)
    large = ImageFont.truetype(font_path, 172)
    small = ImageFont.truetype(font_path, 34)
    center = WIDTH // 2
    face.text((center, HEIGHT // 2), 'DUO CUP', font=large, anchor='mm', fill='#f3f9fc',
              stroke_width=1, stroke_fill='#f3f9fc')
    face.text((center, 675), '× CaseForge', font=small, anchor='mm', fill='#cae6f6')
    for x, height in [(center - 28, 28), (center + 4, 42)]:
        face.polygon([(x, 399), (x + 18, 399), (x + 18 + height // 2, 399 - height),
                      (x + height // 2, 399 - height)], fill='#91d8ff')
    return slate


def frame(index, slate):
    point = -150 + (WIDTH + SLOPE + 320) * smooth(index / 23)
    tail = -130 + (WIDTH + SLOPE + 200) * smooth((index - 28) / 22)
    coverage = Image.new('L', SIZE)
    draw = ImageDraw.Draw(coverage)
    edge(draw, point, 255)
    edge(draw, tail, 0)

    coloring = slate.copy()
    draw = ImageDraw.Draw(coloring)
    for width, color in [(54, '#284c61'), (19, '#86d1f6'), (4, '#e6f4fb')]:
        draw.polygon([(point - width, 0), (point, 0), (point - SLOPE, HEIGHT),
                      (point - SLOPE - width, HEIGHT)], fill=color)
    for width, color in [(34, '#42697c'), (9, '#a3d9f4')]:
        draw.polygon([(tail, 0), (tail + width, 0), (tail + width - SLOPE, HEIGHT),
                      (tail - SLOPE, HEIGHT)], fill=color)
    coloring.putalpha(coverage)
    return coloring


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--ffmpeg', default='ffmpeg')
    parser.add_argument('--font', default='segoeuib.ttf')
    arguments = parser.parse_args()
    slate = artwork(arguments.font)
    output = Path(__file__).with_name('duo-cup-wave.webm')
    command = [arguments.ffmpeg, '-hide_banner', '-loglevel', 'warning', '-y', '-f', 'rawvideo',
               '-pix_fmt', 'rgba', '-video_size', f'{WIDTH}x{HEIGHT}', '-framerate', str(FPS),
               '-i', 'pipe:0', '-an', '-c:v', 'libvpx-vp9', '-pix_fmt', 'yuva420p',
               '-crf', '20', '-b:v', '0', '-row-mt', '1', '-cpu-used', '3', str(output)]
    with Popen(command, stdin=-1) as process:
        with process.stdin as stream:
            for index in range(52):
                stream.write(frame(index, slate).tobytes())
        if process.wait() != 0:
            raise SystemExit('FFmpeg could not encode the stinger')


if __name__ == '__main__':
    main()
