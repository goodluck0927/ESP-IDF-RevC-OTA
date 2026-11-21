<template>
  <svg :width="size" :height="size" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
    <path v-for="(path, index) in paths[name] ?? paths.chip" :key="index" :d="path" />
  </svg>
</template>

<script setup lang="ts">
withDefaults(defineProps<{ name: string; size?: number }>(), { size: 18 })

const paths: Record<string, string[]> = {
  grid: ['M3 3h7v7H3z M14 3h7v7h-7z M3 14h7v7H3z M14 14h7v7h-7z'],
  activity: ['M3 12h4l3-8 4 16 3-8h4'],
  nodes: ['M4 8V4h4v4z M16 14h4v4h-4z M4 16h4v4H4z M8 6h4v10h4 M6 8v8'],
  bell: ['M18 8a6 6 0 0 0-12 0c0 7-3 7-3 9h18c0-2-3-2-3-9 M10 21h4'],
  puzzle: ['M9 3h6v5c3-2 5-1 5 1s-2 3-5 1v5h-5c2 3 1 5-1 5s-3-2-1-5H3V9h5C6 6 7 4 9 4z'],
  arrow: ['M5 12h14 M14 7l5 5-5 5'],
  download: ['M12 3v12 M7 10l5 5 5-5 M4 16v5h16v-5'],
  plus: ['M12 5v14 M5 12h14'],
  chevron: ['M9 5l7 7-7 7'],
  thermometer: ['M9 14.5V5a3 3 0 0 1 6 0v9.5a5 5 0 1 1-6 0z M12 9v9 M18 5h3 M18 9h2'],
  droplet: ['M12 2S5 10 5 15a7 7 0 0 0 14 0c0-5-7-13-7-13z M8 15a4 4 0 0 0 4 4'],
  sun: ['M16 12a4 4 0 1 0-8 0 4 4 0 0 0 8 0 M12 2v2 M12 20v2 M2 12h2 M20 12h2 M5 5l1.5 1.5 M17.5 17.5L19 19 M5 19l1.5-1.5 M17.5 6.5L19 5'],
  power: ['M12 2v10 M6.3 5.3a9 9 0 1 0 11.4 0'],
  chip: ['M6 6h12v12H6z M9 9h6v6H9z M9 3v3 M15 3v3 M9 18v3 M15 18v3 M3 9h3 M3 15h3 M18 9h3 M18 15h3'],
  clock: ['M12 22a10 10 0 1 0 0-20 10 10 0 0 0 0 20 M12 6v6l4 2'],
  wifi: ['M2 8a16 16 0 0 1 20 0 M5 12a11 11 0 0 1 14 0 M8 16a6 6 0 0 1 8 0 M12 20h.01'],
  more: ['M5 12h.01 M12 12h.01 M19 12h.01'],
  settings: ['M12 8a4 4 0 1 0 0 8 4 4 0 0 0 0-8 M10 2h4l1 3 3 1 3 3-1 3 1 3-3 3-3 1-1 3h-4l-1-3-3-1-3-3 1-3-1-3 3-3 3-1z'],
  close: ['M6 6l12 12 M18 6L6 18'],
  check: ['M5 12l4 4L19 6'],
  search: ['M10.5 18a7.5 7.5 0 1 0 0-15 7.5 7.5 0 0 0 0 15 M16 16l5 5'],
  file: ['M5 3h9l5 5v13H5z M14 3v6h5 M8 13h8 M8 17h6'],
  external: ['M14 3h7v7 M10 14L21 3 M10 3H3v18h18v-7'],
  play: ['M7 4l14 8-14 8z'],
  pause: ['M7 4h3v16H7z M14 4h3v16h-3z'],
  trash: ['M3 6h18 M9 6V3h6v3 M5 6l1 15h12l1-15 M10 10v7 M14 10v7'],
  copy: ['M8 8h13v13H8z M16 8V3H3v13h5'],
  filter: ['M3 4h18l-7 8v7l-4 2v-9z'],
  info: ['M12 22a10 10 0 1 0 0-20 10 10 0 0 0 0 20 M12 11v6 M12 7h.01'],
  trend: ['M3 17l6-6 4 4 8-10 M15 5h6v6'],
  shield: ['M12 2l8 4v6c0 5-8 10-8 10S4 17 4 12V6z M8 12l3 3 5-6'],
  database: ['M21 5c0 2-4 3-9 3S3 7 3 5s4-3 9-3 9 1 9 3z M3 5v14c0 2 4 3 9 3s9-1 9-3V5 M3 12c0 2 4 3 9 3s9-1 9-3'],
  terminal: ['M4 5l6 6-6 6 M13 18h8'],
  refresh: ['M20 7V2 M20 7h-5 M4 17v5 M4 17h5 M20 7a9 9 0 0 0-16 1 M4 17a9 9 0 0 0 16-1'],
  leaf: ['M20 3C8 1 2 8 5 15s15 4 15-12z M4 21L16 8'],
  gauge: ['M12 21a9 9 0 1 0 0-18 9 9 0 0 0 0 18z M12 12l4-4 M12 12h.01'],
  camera: ['M4 8h3l2-2h6l2 2h3v11H4z M12 16a3.5 3.5 0 1 0 0-7 3.5 3.5 0 0 0 0 7z'],
  scan: ['M4 8V4h4 M20 8V4h-4 M4 16v4h4 M20 16v4h-4 M4 12h16'],
  globe: ['M12 22a10 10 0 1 0 0-20 10 10 0 0 0 0 20 M2 12h20 M12 2c3 3 3 17 0 20 M12 2c-3 3-3 17 0 20'],
}
</script>
