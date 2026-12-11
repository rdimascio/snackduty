import type { AnchorHTMLAttributes, ReactNode } from "react";

import { buttonClass } from "./styles";
import type { ButtonSize, ButtonVariant } from "./styles";

type ButtonLinkProps = AnchorHTMLAttributes<HTMLAnchorElement> & {
  variant?: ButtonVariant;
  size?: ButtonSize;
};

export function ButtonLink({
  className,
  variant = "primary",
  size = "md",
  ...props
}: ButtonLinkProps): ReactNode {
  return <a className={buttonClass(variant, size, className)} {...props} />;
}
