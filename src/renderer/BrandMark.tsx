/** App brand mark: the same ocean-and-sailboat glyph as the Android app icon. */
export function BrandMark(props: { size?: number; className?: string }): React.JSX.Element {
  const size = props.size ?? 26
  return (
    <svg
      className={props.className}
      width={size}
      height={size}
      viewBox="0 0 108 108"
      aria-hidden="true"
      style={{ display: 'block', flex: '0 0 auto' }}
    >
      <path
        fill="#A5D8F5"
        d="M22,0H86A22,22 0 0 1 108,22V86A22,22 0 0 1 86,108H22A22,22 0 0 1 0,86V22A22,22 0 0 1 22,0Z"
      />
      <g clipPath="url(#oh-brand-clip)">
        <path
          fill="#4FA8FF"
          d="M0,68C9,58 18,58 27,68C36,78 45,78 54,68C63,58 72,58 81,68C90,78 99,78 108,68L108,108L0,108Z"
        />
        <path
          fill="#1E90FF"
          d="M0,86C9,96 18,96 27,86C36,76 45,76 54,86C63,96 72,96 81,86C90,76 99,76 108,86L108,108L0,108Z"
        />
      </g>
      <path fill="#FFFFFF" d="M24,66L84,66C82,80 26,80 24,66Z" />
      <path fill="#FFFFFF" d="M53,28L53,62L27,62Z" />
      <path fill="#FFFFFF" d="M57,35L57,62L81,62Z" />
      <defs>
        <clipPath id="oh-brand-clip">
          <path d="M22,0H86A22,22 0 0 1 108,22V86A22,22 0 0 1 86,108H22A22,22 0 0 1 0,86V22A22,22 0 0 1 22,0Z" />
        </clipPath>
      </defs>
    </svg>
  )
}