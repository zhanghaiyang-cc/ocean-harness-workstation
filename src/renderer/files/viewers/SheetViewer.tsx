/**
 * Spreadsheet viewer with cell editing for xlsx and csv.
 *
 * Saving rewrites the workbook through SheetJS, which does not round-trip
 * charts, macros or conditional formatting. The save button therefore warns
 * before writing rather than after the data is gone.
 */
import { useEffect, useState } from 'react'
import * as XLSX from 'xlsx'
import { errorText, fsApi, type FileStat } from '../fsApi.ts'

/** Rows rendered per sheet; a huge sheet would otherwise freeze the pane. */
const MAX_ROWS = 2000
const MAX_COLS = 200

interface Sheet {
  name: string
  /** Display text per cell; what the user edits. */
  rows: string[][]
  /**
   * Original cell types, indexed like `rows`. Writing back the display text
   * alone would turn every number and date into a string.
   */
  types: Array<Array<string | undefined>>
}

interface Props {
  file: FileStat
  onDirtyChange: (dirty: boolean) => void
}

export function SheetViewer({ file, onDirtyChange }: Props): React.JSX.Element {
  const [sheets, setSheets] = useState<Sheet[]>([])
  const [saved, setSaved] = useState<string>('')
  const [active, setActive] = useState(0)
  const [mtime, setMtime] = useState(0)
  const [loading, setLoading] = useState(true)
  const [error, setError] = useState<string | null>(null)
  const [status, setStatus] = useState<string | null>(null)
  const [confirmSave, setConfirmSave] = useState(false)

  // Compare only what the user can change; cell types are derived, not edited.
  const fingerprint = JSON.stringify(sheets.map((sheet) => ({ name: sheet.name, rows: sheet.rows })))
  const dirty = fingerprint !== saved

  useEffect(() => {
    onDirtyChange(dirty)
  }, [dirty, onDirtyChange])

  useEffect(() => {
    let alive = true
    setLoading(true)
    setError(null)
    setStatus(null)
    setConfirmSave(false)
    void fsApi
      .readBinary(file.path)
      .then((payload) => {
        if (!alive) return
        const bytes = Uint8Array.from(atob(payload.base64), (ch) => ch.charCodeAt(0))
        const book = XLSX.read(bytes, { type: 'array', cellDates: true })
        const parsed: Sheet[] = book.SheetNames.map((name) => {
          const sheetRef = book.Sheets[name]
          const grid = XLSX.utils.sheet_to_json<string[]>(sheetRef, {
            header: 1,
            raw: false,
            defval: '',
            blankrows: false,
          })
          const rows = grid
            .slice(0, MAX_ROWS)
            .map((row) => (row ?? []).slice(0, MAX_COLS).map((cell) => String(cell ?? '')))
          const types = rows.map((row, r) =>
            row.map((_, c) => {
              const address = XLSX.utils.encode_cell({ r, c })
              return sheetRef[address]?.t
            }),
          )
          return { name, rows, types }
        })
        setSheets(parsed)
        setSaved(JSON.stringify(parsed.map((sheet) => ({ name: sheet.name, rows: sheet.rows }))))
        setMtime(payload.mtime)
        setActive(0)
      })
      .catch((cause: unknown) => {
        if (alive) setError(errorText(cause))
      })
      .finally(() => {
        if (alive) setLoading(false)
      })
    return () => {
      alive = false
    }
  }, [file.path])

  const setCell = (rowIndex: number, colIndex: number, value: string): void => {
    setSheets((current) =>
      current.map((sheet, index) => {
        if (index !== active) return sheet
        const rows = sheet.rows.map((row, r) =>
          r === rowIndex ? row.map((cell, c) => (c === colIndex ? value : cell)) : row,
        )
        return { ...sheet, rows }
      }),
    )
  }

  const save = async (): Promise<void> => {
    setError(null)
    setStatus(null)
    try {
      const book = XLSX.utils.book_new()
      for (const sheet of sheets) {
        const grid = sheet.rows.map((row, r) =>
          row.map((cell, c) => {
            if (cell === '') return null
            // An untouched numeric or date cell keeps its type; a cell the user
            // retyped is stored as the text they typed.
            const kind = sheet.types[r]?.[c]
            if (kind === 'n' && cell.trim() !== '' && Number.isFinite(Number(cell))) return Number(cell)
            if (kind === 'b') return cell === 'true' || cell === 'TRUE' || cell === '1'
            return cell
          }),
        )
        XLSX.utils.book_append_sheet(book, XLSX.utils.aoa_to_sheet(grid), sheet.name)
      }
      const out = XLSX.write(book, { bookType: file.path.endsWith('.csv') ? 'csv' : 'xlsx', type: 'array' })
      const bytes = new Uint8Array(out as ArrayBuffer)
      const base64 = btoa(Array.from(bytes, (b) => String.fromCharCode(b)).join(''))
      const result = await fsApi.writeBinary(file.path, base64, mtime)
      setSaved(JSON.stringify(sheets.map((entry) => ({ name: entry.name, rows: entry.rows }))))
      setMtime(result.mtime)
      setConfirmSave(false)
      setStatus('已保存')
    } catch (cause) {
      setError(errorText(cause))
    }
  }

  if (loading) return <div className="viewer-note">加载中…</div>
  if (error && sheets.length === 0) return <div className="viewer-note error">{error}</div>
  const sheet = sheets[active]
  if (!sheet) return <div className="viewer-note">工作簿是空的</div>

  return (
    <div className="viewer viewer-sheet">
      <div className="viewer-bar">
        {sheets.length > 1 && (
          <span className="sheet-tabs">
            {sheets.map((entry, index) => (
              <button
                key={entry.name}
                className={`ghost small ${index === active ? 'active' : ''}`}
                onClick={() => setActive(index)}
              >
                {entry.name}
              </button>
            ))}
          </span>
        )}
        <span className="viewer-meta">
          {sheet.rows.length} 行{sheet.rows[0] ? ` × ${sheet.rows[0].length} 列` : ''}
          {sheet.rows.length >= MAX_ROWS && `（仅显示前 ${MAX_ROWS} 行）`}
        </span>
        <span className="viewer-spacer" />
        {status && <span className="viewer-status">{status}</span>}
        {error && <span className="viewer-status error">{error}</span>}
        {confirmSave ? (
          <>
            <span className="viewer-status error">保存会丢失图表、宏与条件格式</span>
            <button className="ghost small" onClick={() => setConfirmSave(false)}>取消</button>
            <button className="primary small" onClick={() => void save()}>仍然保存</button>
          </>
        ) : (
          <button className="primary small" onClick={() => setConfirmSave(true)} disabled={!dirty}>
            保存
          </button>
        )}
      </div>
      <div className="viewer-scroll sheet-scroll">
        <table className="sheet-grid">
          <tbody>
            {sheet.rows.map((row, rowIndex) => (
              <tr key={rowIndex}>
                <td className="sheet-no">{rowIndex + 1}</td>
                {row.map((cell, colIndex) => (
                  <td key={colIndex}>
                    <input
                      value={cell}
                      onChange={(event) => setCell(rowIndex, colIndex, event.target.value)}
                    />
                  </td>
                ))}
              </tr>
            ))}
          </tbody>
        </table>
      </div>
    </div>
  )
}
