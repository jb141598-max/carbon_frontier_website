// Only these two verified sign-in addresses share a profile. Registration verifies
// the address entered. Password recovery uses the primary account's inbox.
export const PRIMARY_EMAIL = "jb141598@gmail.com";
export const SCHOOL_EMAIL = "jb14296@bullischarterschool.com";

export function accountEmail(value) {
  const email = String(value || "").trim().toLowerCase();
  return email === SCHOOL_EMAIL ? PRIMARY_EMAIL : email;
}
