/**
 * Short sales policies for the two teaching companies. They are data, not code
 * tied to a tenant ID: `npm run embed` maps each set to the company read from
 * `.dev.vars`, so the same file can be loaded into any branch.
 *
 * Every rule sits on its own line so one passage is one rule, and the line
 * number a search returns is the line a person can check in the source file.
 * The enterprise company allows a bigger discount, returns for longer and pays
 * later than the shared company, which makes "same question, each company's own
 * rule" easy to see in Claude and ChatGPT.
 */
export type PolicyCompany = "shared" | "enterprise";

export interface PolicyDocument {
  documentId: string;
  title: string;
  /** The file a reader would open to check a citation. */
  source: string;
  content: string;
}

export interface PolicyPassage {
  documentId: string;
  line: number;
  content: string;
}

export const POLICY_DOCUMENTS: Record<PolicyCompany, PolicyDocument[]> = {
  shared: [
    {
      documentId: "discounts",
      title: "Discount policy",
      source: "discounts.md",
      content: [
        "1. Standard discounts for new customers are limited to 10 percent of the list price.",
        "2. Discounts between 10 and 20 percent require written approval from the sales manager.",
        "3. No discount may exceed 20 percent without the finance director's signature.",
        "4. Volume discounts apply only to orders of 50 units or more.",
        "5. Promotional discounts cannot be combined with volume discounts.",
      ].join("\n"),
    },
    {
      documentId: "returns",
      title: "Returns policy",
      source: "returns.md",
      content: [
        "1. Customers may return unopened items within 30 days of delivery for a full refund.",
        "2. Opened items may be returned within 30 days but incur a 15 percent restocking fee.",
        "3. Damaged or faulty goods are replaced at no cost when reported within 7 days.",
        "4. Return shipping is free only for faulty goods; otherwise the customer pays.",
        "5. Refunds are issued to the original payment method within 10 business days.",
      ].join("\n"),
    },
    {
      documentId: "credit-terms",
      title: "Credit terms",
      source: "credit-terms.md",
      content: [
        "1. Standard payment terms are 14 days from the invoice date.",
        "2. Customers with 12 months of on-time payments may request 30-day terms.",
        "3. Late payments incur a 2 percent monthly interest charge.",
        "4. New customers must pay in advance for their first order.",
        "5. Credit limits are reviewed every six months by the finance team.",
      ].join("\n"),
    },
  ],
  enterprise: [
    {
      documentId: "discounts",
      title: "Discount policy",
      source: "discounts.md",
      content: [
        "1. Standard discounts for new customers are limited to 15 percent of the list price.",
        "2. Discounts between 15 and 25 percent require written approval from the sales manager.",
        "3. No discount may exceed 25 percent without the finance director's signature.",
        "4. Volume discounts apply only to orders of 100 units or more.",
        "5. Promotional discounts cannot be combined with volume discounts.",
      ].join("\n"),
    },
    {
      documentId: "returns",
      title: "Returns policy",
      source: "returns.md",
      content: [
        "1. Customers may return unopened items within 45 days of delivery for a full refund.",
        "2. Opened items may be returned within 45 days but incur a 10 percent restocking fee.",
        "3. Damaged or faulty goods are replaced at no cost when reported within 14 days.",
        "4. Return shipping is free only for faulty goods; otherwise the customer pays.",
        "5. Refunds are issued to the original payment method within 5 business days.",
      ].join("\n"),
    },
    {
      documentId: "credit-terms",
      title: "Credit terms",
      source: "credit-terms.md",
      content: [
        "1. Standard payment terms are 30 days from the invoice date.",
        "2. Customers with 24 months of on-time payments may request 60-day terms.",
        "3. Late payments incur a 1.5 percent monthly interest charge.",
        "4. New customers must pay in advance for their first order.",
        "5. Credit limits are reviewed every twelve months by the finance team.",
      ].join("\n"),
    },
  ],
};

/**
 * One passage per non-empty line. The line number is kept, not renumbered, so a
 * citation points at the rule's real place in the document. Blank lines are
 * skipped rather than becoming empty passages.
 */
export function splitIntoPassages(
  content: string,
  documentId: string,
): PolicyPassage[] {
  return content
    .split(/\r?\n/)
    .map((line, index) => ({
      documentId,
      line: index + 1,
      content: line.trim(),
    }))
    .filter((passage) => passage.content !== "");
}
