import { useEffect, useState } from 'react'
import { CMD, invoke } from './store.ts'

export type ThemeKey = 'clear' | 'fresh' | 'ocean' | 'paper' | 'nova' | 'night'

export const THEMES: Array<{ key: ThemeKey; label: string; desc: string; swatch: string[] }> = [
  { key: 'clear', label: '澄明', desc: '利落留白，清晰高效', swatch: ['#eef2f5', '#dce5e8', '#00677a', '#171c1e'] },
  { key: 'fresh', label: '青野', desc: '自然柔绿，轻松呼吸', swatch: ['#eef3e9', '#dfe8d8', '#356a43', '#192017'] },
  { key: 'ocean', label: '深海', desc: '静谧蓝色，专注沉浸', swatch: ['#e9f1f7', '#d8e3eb', '#175b8f', '#15232d'] },
  { key: 'paper', label: '暖笺', desc: '暖纸墨色，温润阅读', swatch: ['#f0eadf', '#e6dcce', '#824628', '#2d2924'] },
  { key: 'nova', label: '星轨', desc: '明暗切角，未来节拍', swatch: ['#ecefe6', '#e0e5d5', '#435900', '#191c16'] },
  { key: 'night', label: '夜空', desc: '深色星幕，浅色文字', swatch: ['#0b0f1e', '#2a3050', '#c7c2ff', '#e2e4f5'] },
]

const KEY = 'oh-workstation-theme'

function isThemeKey(value: unknown): value is ThemeKey {
  return THEMES.some((t) => t.key === value)
}

export function useTheme(): { theme: ThemeKey; setTheme: (key: ThemeKey) => void } {
  const [theme, setThemeState] = useState<ThemeKey>(() => {
    const stored = localStorage.getItem(KEY) as ThemeKey | null
    return isThemeKey(stored) ? stored : 'clear'
  })

  useEffect(() => {
    document.documentElement.dataset.theme = theme
    localStorage.setItem(KEY, theme)
  }, [theme])

  // Other windows (e.g. OhChat) follow theme changes made in settings.
  useEffect(() => {
    const off = window.api?.onTheme?.((payload) => {
      if (isThemeKey(payload)) setThemeState(payload)
    })
    return () => off?.()
  }, [])

  const setTheme = (key: ThemeKey): void => {
    setThemeState(key)
    void invoke(CMD.themeSet, key).catch(() => undefined)
  }

  return { theme, setTheme }
}
