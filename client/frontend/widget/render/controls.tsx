// Only presentational primitives: unlike the application Action component,
// these do not have the application UI context or a general-purpose command.
import { Button, Alert } from "@chakra-ui/react";
import type { CSSProperties, ReactNode } from "react";

export function LocalButton({
  children,
  onClick,
  disabled,
  style,
}: {
  children: ReactNode;
  onClick: () => void;
  disabled?: boolean;
  style?: CSSProperties;
}) {
  return (
    <Button
      type="button"
      size="sm"
      variant="outline"
      onClick={onClick}
      disabled={disabled}
      style={style}
    >
      {children}
    </Button>
  );
}

export function LocalNotice({ children }: { children: ReactNode }) {
  return (
    <Alert.Root status="error" className="notice">
      <Alert.Indicator />
      <Alert.Content>
        <Alert.Description>{children}</Alert.Description>
      </Alert.Content>
    </Alert.Root>
  );
}
