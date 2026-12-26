export function redirectToSignIn(next = "/"): void {
  window.location.assign(`/sign-in?next=${encodeURIComponent(next)}`);
}
