import * as React from "react";
import { cn } from "@/lib/utils";

const VARIANT_CLASSES = {
  default: "arcaea-button-primary",
  secondary: "arcaea-button-secondary",
  ghost: "arcaea-button-ghost",
  danger: "arcaea-button-danger",
} as const;

const SIZE_CLASSES = {
  default: "arcaea-button-md",
  sm: "arcaea-button-sm",
  lg: "arcaea-button-lg",
  icon: "arcaea-button-icon",
} as const;

interface ButtonProps extends React.ButtonHTMLAttributes<HTMLButtonElement> {
  variant?: keyof typeof VARIANT_CLASSES;
  size?: keyof typeof SIZE_CLASSES;
}

const Button = React.forwardRef<HTMLButtonElement, ButtonProps>(
  ({ className, variant = "default", size = "default", ...props }, ref) => (
    <button
      className={cn("arcaea-button", VARIANT_CLASSES[variant], SIZE_CLASSES[size], className)}
      ref={ref}
      {...props}
    />
  ),
);
Button.displayName = "Button";

export { Button };
