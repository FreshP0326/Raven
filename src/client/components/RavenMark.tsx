export function RavenMark({size=44}:{size?:number}) {
  return <svg width={size} height={size} aria-hidden="true" xmlns="http://www.w3.org/2000/svg" viewBox="0 0 128 128" fill="none">
  <rect width="128" height="128" rx="28" fill="#111827"/>
  <path d="M34 36L60 90L79 60" stroke="#FFFFFF" strokeWidth="24" strokeLinecap="round" strokeLinejoin="round"/>
  <path d="M34 36L60 90L79 60" stroke="#111827" strokeWidth="11" strokeLinecap="round" strokeLinejoin="round"/>
  <circle cx="94" cy="35" r="10.5" fill="var(--accent, #0F9D7A)"/>
</svg>;
}
