import React from 'react';

interface IconProps {
  name: string;
  size?: number;
  filled?: boolean;
  className?: string;
  ariaHidden?: boolean;
}

export const Icon: React.FC<IconProps> = ({
  name,
  size = 18,
  filled = false,
  className = '',
  ariaHidden = true,
}) => {
  return (
    <span
      aria-hidden={ariaHidden}
      className={`material-symbols-outlined shrink-0 ${className}`}
      style={{
        fontSize: `${size}px`,
        fontVariationSettings: filled ? "'FILL' 1" : "'FILL' 0",
      }}
    >
      {name}
    </span>
  );
};
