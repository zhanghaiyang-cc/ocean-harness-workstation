/**
 * Placeholder for rail destinations that are not built yet. Says so plainly
 * instead of showing an empty page that looks broken.
 */
export function StubView({
  label,
  onBack,
  topActions,
  trailActions,
}: {
  label: string
  onBack: () => void
  topActions?: React.ReactNode
  trailActions?: React.ReactNode
}): React.JSX.Element {
  return (
    <main className="main">
      <header className="topbar">
        {topActions}
        <span className="doc-title">{label}</span>
        <span style={{ flex: 1 }} />
        {trailActions}
      </header>
      <div className="empty-state">
        <h2>功能开发中</h2>
        <p>「{label}」还没有实现，当前版本只包含会话与任务执行。</p>
        <button className="primary" onClick={onBack}>
          返回对话
        </button>
      </div>
    </main>
  )
}
