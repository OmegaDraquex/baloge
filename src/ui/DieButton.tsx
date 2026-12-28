interface DieButtonProps {
  rolling: boolean;
  disabled?: boolean;
  onRoll: () => void;
}

export function DieButton({ rolling, disabled, onRoll }: DieButtonProps) {
  return (
    <button
      type="button"
      className={`die-btn${rolling ? ' rolling' : ''}`}
      onClick={onRoll}
      disabled={disabled || rolling}
      aria-label="Roll for White or Black and start game"
      title="Roll for White or Black"
    >
      <svg
        className="die-svg"
        width="76"
        height="76"
        viewBox="0 0 80 80"
        fill="none"
        xmlns="http://www.w3.org/2000/svg"
        aria-hidden="true"
      >
        <rect
          x="8"
          y="8"
          width="64"
          height="64"
          rx="16"
          fill="#1b202b"
          stroke="#3a4354"
          strokeWidth="2.5"
        />
        <rect
          x="11"
          y="11"
          width="58"
          height="58"
          rx="13"
          stroke="rgba(255,255,255,0.06)"
          strokeWidth="1.5"
        />
        <circle cx="26" cy="26" r="4.8" fill="#e8ecf2" />
        <circle cx="54" cy="26" r="4.8" fill="#e8ecf2" />
        <circle cx="40" cy="40" r="5.2" fill="#2dd4bf" />
        <circle cx="26" cy="54" r="4.8" fill="#e8ecf2" />
        <circle cx="54" cy="54" r="4.8" fill="#e8ecf2" />
      </svg>
    </button>
  );
}
