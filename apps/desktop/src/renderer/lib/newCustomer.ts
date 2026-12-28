/** What a search that found nobody starts a new customer with: a phone number goes in Phone, anything else is the name. */
export function newCustomerFrom(typed: string): { name: string; phone: string } {
  const text = typed.trim();
  const isPhone = /^\+?[\d\s().-]+$/.test(text) && text.replace(/\D/g, "").length >= 7;
  return isPhone ? { name: "", phone: text } : { name: text, phone: "" };
}
