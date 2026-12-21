"use client";

import { forwardRef, useId } from "react";

interface InputProps extends React.InputHTMLAttributes<HTMLInputElement> {
  label?: string;
  mono?: boolean;
  dot?: string;
}

const Input = forwardRef<HTMLInputElement, InputProps>(
  ({ label, mono, dot, className = "", id, ...props }, ref) => {
    const generatedId = useId();
    const inputId = id ?? generatedId;

    return (
      <div>
        {label && (
          <label className="label" htmlFor={inputId}>
            {dot && (
              <span
                aria-hidden="true"
                className="inline-block w-2 h-2 rounded-full mr-2 align-middle"
                style={{ background: dot }}
              />
            )}
            {label}
          </label>
        )}
        <input
          ref={ref}
          className={`input ${mono ? "font-mono text-xs" : ""} ${className}`}
          {...props}
          id={inputId}
        />
      </div>
    );
  }
);

Input.displayName = "Input";

export default Input;
