# SASACATION PRODUCT STRATEGY

**Version:** 0.1-draft\
**Date:** 24 November 2026\
**Status:** Strategic working document --- hypotheses require validation

------------------------------------------------------------------------

## 1. Executive Summary

Sasacation aims to become a technology platform that helps travel
operators run and grow their businesses while giving travelers a more
connected, personalized, and convenient travel experience.

The initial strategic focus is **B2B2C**: travel operators are the
primary paying customers, while travelers are the end users. Sasacation
should not begin by attempting to replace every travel marketplace or
build every travel feature. It should first solve a focused set of
operational and customer-experience problems for Indonesian travel
operators, then expand based on evidence.

The product strategy is to evolve the existing Flutter application and
Node.js backend, preserving useful capabilities and avoiding an
unnecessary rewrite. The existing codebase provides a
foundation---including traveler discovery, hotel-oriented booking,
itinerary, group travel, AI assistance, payments, notifications, and
partner-related capabilities---but it is not yet evidence of a complete
operator platform.

**Strategic thesis:** If Sasacation gives travel operators tools to
publish and manage trips, convert inquiries into bookings, coordinate
participants and payments, and provide a better traveler
experience---without requiring them to adopt a fragmented collection of
tools---it can create recurring B2B value and a differentiated consumer
experience.

This thesis must be validated with operator interviews, workflow
observation, pilot partners, and measurable outcomes before broad
development or market expansion.

------------------------------------------------------------------------

## 2. Vision, Mission, and Positioning

### Vision

Make travel easier to plan, operate, and experience through connected
technology.

### Mission

Help travel businesses deliver reliable, personalized travel experiences
and help travelers confidently discover, book, and manage their trips.

### Positioning (working hypothesis)

Sasacation is a travel operating and experience platform for travel
operators and their travelers---not simply another destination discovery
app.

### Positioning statement

For Indonesian travel operators who manage trips, customers, schedules,
bookings, and payments across disconnected tools, Sasacation provides a
connected workspace and traveler experience. Unlike a collection of
spreadsheets, messaging apps, forms, and standalone booking tools,
Sasacation aims to connect the operator workflow with the traveler's
journey in one product ecosystem.

This positioning is provisional and should be tested against operator
alternatives and willingness to pay.

------------------------------------------------------------------------

## 3. Market and Customer Focus

### Initial market

-   **Geography:** Indonesia.
-   **Initial customer type:** Small and medium-sized travel operators,
    tour organizers, and experience providers whose workflows are
    currently manual or fragmented.
-   **Primary buyer:** Owner, business manager, or operations lead.
-   **Daily users:** Sales, operations, trip coordinators, and customer
    support staff.
-   **End users:** Individual travelers and group-trip participants.
-   **Expansion:** Broader Indonesian travel businesses first;
    international expansion only after repeatable product-market fit and
    operational readiness.

### Customer segments to investigate

1.  **Tour and package operators** --- sell scheduled or custom tours
    and need package, departure, participant, payment, and trip
    coordination.
2.  **Group-trip organizers** --- manage communities, group itineraries,
    participant coordination, shared expenses, and decisions.
3.  **Experience providers** --- sell local activities or experiences
    with availability, capacity, and customer communication.
4.  **Travel agencies** --- broader service providers with customer
    records, quotations, bookings, and after-sales workflows.

The first segment should be selected based on pain intensity, workflow
frequency, access to pilot customers, sales cycle, and willingness to
pay---not market size alone.

### Ideal early adopter (hypothesis)

An operator that: - manages multiple trips or departures each month; -
coordinates customers and staff through chat, spreadsheets, and manual
payment tracking; - experiences recurring administrative errors or lost
follow-ups; - is willing to trial a new workflow with real trips; - can
provide feedback and baseline metrics.

------------------------------------------------------------------------

## 4. Customer Problems and Hypotheses

These are hypotheses---not validated market findings.

  -----------------------------------------------------------------------
  Problem hypothesis      Current workaround to   Potential Sasacation
                          investigate             outcome
  ----------------------- ----------------------- -----------------------
  Trip information is     Spreadsheets, PDFs,     One source of truth for
  scattered across        chat messages           packages and departures
  documents and chats                             

  Inquiry-to-booking      Manual reminders and    Customer pipeline and
  follow-up is            chat history            booking follow-up
  inconsistent                                    

  Participant data is     Forms and spreadsheets  Structured participant
  difficult to maintain                           records

  Payment status is hard  Bank transfers, chat    Payment status,
  to reconcile            screenshots,            transaction history,
                          spreadsheets            reconciliation support

  Trip changes are        Broadcast messages and  Central trip updates
  communicated            manual updates          and notifications
  inconsistently                                  

  Travelers lack a shared Group chats, separate   Traveler trip view,
  trip workspace          itinerary files         itinerary, tasks, and
                                                  group coordination

  Operators have limited  Manual reporting        Basic sales, booking,
  insight into                                    occupancy, and payment
  performance                                     metrics
  -----------------------------------------------------------------------

### Validation requirements

Before treating these problems as priorities: - interview at least
10--15 operators across the selected segment; - observe at least 3 real
workflows from inquiry to trip completion; - identify the tools
currently used and switching barriers; - quantify time, error,
lost-sales, or customer-support costs where possible; - test a clickable
prototype or concierge workflow; - secure 2--3 pilot operators willing
to use the product for real trips.

------------------------------------------------------------------------

## 5. Value Proposition

### For travel operators

-   Reduce repetitive administration and manual coordination.
-   Keep package, departure, booking, participant, and payment
    information organized.
-   Improve inquiry follow-up and booking conversion visibility.
-   Communicate trip changes with less fragmentation.
-   Understand operational and commercial performance.

### For travelers

-   Discover clear, trustworthy trip information.
-   Book and track their booking more confidently.
-   Access itinerary, trip updates, tasks, and essential trip details in
    one place.
-   Coordinate with other participants where the trip supports group
    features.
-   Receive relevant AI assistance without losing control over important
    decisions.

### For the ecosystem

Connect operator workflows and traveler experiences so that operator
actions (booking confirmation, itinerary updates, payment status, trip
announcements) can become useful traveler-facing information, subject to
permissions and privacy controls.

------------------------------------------------------------------------

## 6. Product Strategy and Product Surfaces

Sasacation is envisioned as a shared platform with two primary
experiences.

### A. Operator Workspace

The operator-facing product should prioritize workflows over a large
collection of dashboards.

Potential core modules: - Organization, staff, roles, and permissions. -
Customer/lead management. - Package and product catalog. - Departure
schedules, capacity, and availability. - Booking and participant
management. - Payment status and reconciliation workflow. - Itinerary
and trip operations. - Customer communication and notifications. - Basic
reporting. - AI-assisted drafting, summarization, and operational
support.

### B. Traveler App

The traveler-facing product should focus on the end-to-end journey: -
Discover destinations, trips, and experiences. - Review package details
and inclusions. - Booking and payment. - Booking status and trip
information. - Itinerary and trip updates. - Group coordination and
polls where appropriate. - Tasks, reminders, notifications, and
wishlist. - AI travel planning and contextual assistance.

### C. Shared Platform

Both experiences depend on shared capabilities: - Identity and access
management. - Organization and tenant boundaries. - Catalog and trip
data. - Booking lifecycle. - Payments and financial records. -
Notifications. - AI services and background jobs. - Analytics and audit
logs.

------------------------------------------------------------------------

## 7. Product Principles

1.  **Solve a workflow, not just add a feature.** A feature should
    improve a measurable operator or traveler outcome.
2.  **Operator value first, traveler delight second---but connected.**
    Early B2B value should support a better B2C experience.
3.  **Keep the product focused.** Prioritize a small set of workflows
    that can be delivered reliably.
4.  **Mobile-first, not mobile-only.** Travelers may primarily use
    mobile; operators may need a web/desktop workspace for intensive
    administration. Validate this assumption.
5.  **Trust is part of the product.** Booking, payment, participant
    data, and trip changes require clarity, security, and reliability.
6.  **AI is an assistant, not an authority.** AI suggestions should be
    reviewable; important transactions and external actions require user
    confirmation.
7.  **Reuse the existing foundation.** Refactor incrementally and
    preserve backward compatibility when practical.
8.  **Measure before scaling.** Pilot outcomes determine the next
    investment.

------------------------------------------------------------------------

## 8. MVP Strategy

### MVP objective

Prove that a selected travel-operator segment can use Sasacation to
manage and sell real trips with less manual work, and that travelers can
complete bookings and access trip information with a satisfactory
experience.

### Proposed MVP scope

**Operator** - Organization and basic staff access. - Create/manage
packages. - Create scheduled departures with dates, capacity, price, and
status. - Manage inquiries/leads at a basic level. - Create and manage
bookings and participants. - Track payment status and transaction
references. - Publish itinerary and trip updates. - View basic
operational metrics.

**Traveler** - Browse operator trips/packages. - View package and
departure details. - Submit booking. - Pay using an existing supported
payment integration, subject to end-to-end validation. - View
booking/payment status. - Access itinerary and trip updates. - Receive
notifications for important updates.

**Platform** - Tenant-aware authorization. - Auditable booking/payment
state transitions. - Idempotent payment/webhook processing. - Basic
support and error visibility. - Analytics for pilot measurement.

### Explicitly defer unless pilot evidence makes them essential

-   Full marketplace and broad supplier aggregation.
-   Complex dynamic pricing.
-   Advanced CRM automation.
-   Multi-country tax and currency support.
-   Enterprise accounting integrations.
-   AI autonomous booking or payment.
-   Large loyalty/rewards expansion.
-   Sophisticated recommendation systems.
-   Extensive social/community features.

The exact MVP must be reconciled with the Master Spec and current code
before implementation.

------------------------------------------------------------------------

## 9. Business Model and Monetization

Potential revenue models to test:

### 1. SaaS subscription (primary hypothesis)

Monthly or annual operator subscription based on business size, seats,
trip volume, or feature tier.

Possible packaging (not pricing commitments): - **Starter:** basic
trip/package, booking, and customer management. - **Growth:** staff
roles, automation, reporting, higher usage limits. - **Pro:** advanced
operational workflows, integrations, and support.

### 2. Booking/service fee

A fee per booking or transaction, where economics and partner acceptance
permit.

### 3. Payment-related revenue

Potential revenue from payment services only where contract, compliance,
and provider economics support it. Do not assume payment processing
margin.

### 4. Add-on services

Optional features such as branded traveler experiences, advanced
reporting, integrations, or AI usage packages.

### Pricing validation

Test willingness to pay with concrete offers. Avoid final price tiers
until interviews and pilot usage establish: - value delivered per
operator; - cost to serve; - frequency and volume of trips; -
sensitivity to per-booking fees versus subscription; - onboarding and
support burden.

------------------------------------------------------------------------

## 10. Go-to-Market Strategy

### Phase 1 --- Founder-led discovery

-   Recruit operators through personal networks, communities, and direct
    outreach.
-   Interview and observe workflows.
-   Identify a narrow initial segment.
-   Demonstrate prototypes and collect commitments.

### Phase 2 --- Design partners

-   Recruit 2--3 operators as design partners.
-   Provide onboarding and hands-on support.
-   Run real trips through a controlled pilot.
-   Track workflow completion and measurable outcomes.
-   Collect feedback weekly and document feature requests versus actual
    pain.

### Phase 3 --- Repeatable onboarding

-   Turn setup into a documented onboarding flow.
-   Create templates for packages, departures, and itineraries.
-   Build a simple operator help center and support process.
-   Establish a repeatable sales/demo narrative based on validated pain.

### Phase 4 --- Segment expansion

Expand to adjacent operator types only when the first segment shows
retention, repeat use, willingness to pay, and manageable support cost.

### Acquisition channels to test

-   Founder-led outbound.
-   Travel operator communities and associations.
-   Referral incentives between operators.
-   Partnerships with relevant suppliers or communities.
-   Content showing practical operational improvements.
-   Targeted demonstrations and webinars.

Avoid spending heavily on broad consumer acquisition before operator
inventory, booking reliability, and customer support are established.

------------------------------------------------------------------------

## 11. Competitive Landscape

Competitor categories to research---not an exhaustive or verified list:

-   Online travel agencies and travel marketplaces.
-   Tour/package booking platforms.
-   Tour operator management software.
-   CRM and sales tools.
-   Spreadsheet, form, and messaging-based workflows.
-   Payment and accounting tools.
-   Itinerary and group travel applications.

### Competitive research framework

For each competitor or substitute, evaluate: - Target customer and
geography. - Core workflow coverage. - Pricing and revenue model. - Ease
of onboarding. - Booking and payment support. - Operator
administration. - Traveler experience. - Integrations. - Strengths,
weaknesses, and switching costs.

Sasacation should not claim to be superior without evidence. The key
differentiation hypothesis is the connection between operator operations
and the traveler's trip experience, supported by local-market workflows
and AI assistance.

------------------------------------------------------------------------

## 12. Success Metrics

Metrics should be instrumented before the pilot begins.

### North Star candidate

**Completed trips managed through Sasacation with successful operator
and traveler outcomes.**

This is a candidate metric; validate that it reflects recurring product
value and is not easily gamed.

### Operator metrics

-   Active operators per month.
-   Trips/departures created and managed.
-   Booking conversion rate.
-   Time from inquiry to confirmed booking.
-   Administrative time per booking or trip.
-   Booking/payment issues per trip.
-   Operator retention and repeat trip usage.
-   Paid conversion and revenue per operator.

### Traveler metrics

-   Discovery-to-booking conversion.
-   Booking completion rate.
-   Payment success rate.
-   Booking cancellation/refund rate.
-   Trip information engagement.
-   Support requests per booking.
-   Traveler satisfaction after trip completion.

### Platform metrics

-   API and critical-flow availability.
-   Booking/payment state consistency.
-   Duplicate or failed webhook processing.
-   Notification delivery and failure rate.
-   Support resolution time.
-   Security incidents and data-access violations.

Set numeric targets only after baseline data and pilot volumes are
understood.

------------------------------------------------------------------------

## 13. AI Strategy

AI should support real travel workflows and become a differentiator
through context---not be a generic chatbot added to the product.

### Traveler use cases

-   Personalized trip planning.
-   Itinerary suggestions.
-   Contextual Q&A about a trip.
-   Summarizing trip information.
-   Suggestions based on preferences, with transparent assumptions.

### Operator use cases

-   Drafting package descriptions and itineraries.
-   Summarizing customer inquiries.
-   Drafting customer replies.
-   Extracting structured information from inquiry text, subject to
    confirmation.
-   Highlighting operational gaps or upcoming tasks.
-   Search and Q&A over the operator's own authorized data.

### Guardrails

-   Tenant-scoped retrieval and access control.
-   No exposing one operator's data to another.
-   Human confirmation before sending messages or changing bookings.
-   No autonomous payment, refund, or irreversible action.
-   Clear indication of generated content.
-   Evaluation of quality, latency, cost, and failure modes.
-   Prefer deterministic workflows for money, inventory, booking state,
    and permissions.

AI adoption should be evaluated by time saved, conversion improvement,
satisfaction, and task completion---not chatbot engagement alone.

------------------------------------------------------------------------

## 14. Strategic Risks

  -----------------------------------------------------------------------
  Risk                                Mitigation / validation
  ----------------------------------- -----------------------------------
  Operators do not perceive enough    Discovery interviews, pilot
  value to pay                        commitments, pricing tests

  Product scope becomes too broad     Narrow segment and workflow;
                                      explicit MVP exclusions

  Existing code has hidden technical  Baseline tests, incremental
  debt                                refactoring, migration plan

  Booking/payment errors damage trust State machine, idempotency,
                                      reconciliation, audit trail,
                                      end-to-end tests

  Marketplace lacks supply or demand  Begin with operator-led
                                      distribution and curated pilot
                                      inventory

  Operators resist changing tools     Import/templates, onboarding,
                                      workflow fit, gradual adoption

  AI creates inaccurate or unsafe     Human review, scoped data,
  actions                             deterministic transaction logic

  Support/onboarding costs are too    Measure support per operator;
  high                                standardize onboarding

  Privacy or tenant isolation         Threat modeling, access-control
  failures                            tests, audit logs, least privilege
  -----------------------------------------------------------------------

------------------------------------------------------------------------

## 15. Relationship to Existing Sasacation Codebase

The strategy is to **evolve, not rewrite**.

Existing capabilities that may support the direction (subject to a
current code audit): - Traveler authentication and profile. -
Explore/search and destination discovery. - Hotel/property-related data
and booking flows. - Checkout/payment integration. - AI chat/planning. -
Itinerary and trip-related features. - Group travel, expenses, polls,
and participants. - Tasks, notifications, and wishlist. -
Partner/property ownership concepts. - Wallet/loyalty-related backend
components.

Important gaps to validate or design: - Organization and tenant-level
membership/roles. - Operator workspace and staff collaboration. -
Package and departure as first-class concepts. - Booking participants
and operator-specific booking workflows. - Payment reconciliation,
refunds, auditability, and robust idempotency. - Operator analytics and
customer pipeline. - AI operator workflows and background jobs. - Clear
separation of domain modules and API contracts.

This document is strategic. The technical implementation and detailed
target architecture belong in `SASACATION_MASTER_SPEC.md` and the
architecture documents.

------------------------------------------------------------------------

## 16. Validation Roadmap

### Stage 0 --- Evidence gathering

**Goal:** Validate the target segment and core pain. - Interview 10--15
operators. - Observe 3 workflows. - Map current tools and pain points. -
Identify one beachhead segment. - Define baseline metrics. **Exit
criteria:** A clearly ranked problem, evidence of urgency, and 2--3
pilot commitments.

### Stage 1 --- Prototype validation

**Goal:** Validate workflow and usability before implementation. -
Prototype operator package/departure/booking workflow. - Prototype
traveler booking/trip view. - Test with operators and travelers. -
Record usability failures and missing workflow steps. **Exit criteria:**
Users can understand and complete the core workflows; pilot scope is
agreed.

### Stage 2 --- Pilot MVP

**Goal:** Run real trips with a small number of partners. - Implement
minimum operator workflows and traveler experience. - Instrument
metrics. - Establish support and incident process. - Pilot with real
bookings and trips. **Exit criteria:** Real trips completed; critical
booking/payment issues controlled; operators repeat usage and
demonstrate measurable value.

### Stage 3 --- Product-market fit signals

**Goal:** Establish repeatable value and willingness to pay. - Paid or
payment-intent tests. - Repeat operator usage. - Retention and
operational outcomes. - Standardized onboarding. **Exit criteria:**
Consistent evidence across multiple operators---not isolated positive
feedback.

### Stage 4 --- Scale selectively

**Goal:** Expand only proven workflows and segments. - Improve
reliability and automation. - Expand integrations. - Add adjacent
operator segments. - Build repeatable acquisition and support.

------------------------------------------------------------------------

## 17. Strategic Decisions

  -----------------------------------------------------------------------
  Decision                Current direction       Status
  ----------------------- ----------------------- -----------------------
  Business model          B2B2C                   Working decision

  Paying customer         Travel operator         Working decision

  End user                Traveler                Working decision

  Initial geography       Indonesia               Working decision

  Long-term geography     Global                  Vision; not near-term
                                                  scope

  Code strategy           Evolve current          Working decision
                          codebase; no rewrite    

  Initial product wedge   Operator                Hypothesis; validate
                          trip/package/booking    
                          operations connected to 
                          traveler experience     

  Monetization            SaaS first hypothesis,  Unvalidated
                          transaction/add-ons to  
                          test                    

  Platform                Shared backend;         Target direction
                          operator workspace plus 
                          traveler app            

  AI                      Contextual copilot,     Product principle
                          human confirmation for  
                          consequential actions   
  -----------------------------------------------------------------------

------------------------------------------------------------------------

## 18. Open Questions

1.  Which operator segment has the strongest pain and fastest pilot
    access?
2.  What workflow is currently most costly: lead follow-up, package
    management, booking, participant coordination, payment, or trip
    operations?
3.  Will operators pay subscription, transaction fee, or a hybrid?
4.  Does the operator workspace need to be web-first, desktop-friendly,
    or mobile-first?
5.  Which pilot partners can run real trips through Sasacation?
6.  What is the minimum operator workflow that must be complete for a
    pilot?
7.  What support and onboarding can the product team realistically
    provide?
8.  Which existing features should be retained, simplified, or
    deprioritized?
9.  What baseline data can be collected to prove product value?

------------------------------------------------------------------------

## 19. Document Ownership and Update Rules

Use this file as the source of truth for **business direction and
product strategy**.

Update it when: - target segment changes; - positioning or value
proposition changes; - monetization direction changes; -
market/geographic focus changes; - validated customer evidence changes
priorities; - go-to-market strategy changes.

Do not duplicate detailed database schemas, API specifications,
implementation tasks, or architecture decisions here. Link to those
documents instead.

### Documentation relationship

-   `SASACATION_PRODUCT_STRATEGY.md` --- why, for whom, market, value,
    business model, validation, and growth.
-   `SASACATION_MASTER_SPEC.md` --- what the product/system should do
    and how it is designed.
-   `DOMAIN_MODEL.md`, `DATA_MODEL.md`, `API_CONTRACTS.md`,
    `SECURITY.md` --- architecture and technical contracts.
-   `ROADMAP.md` --- delivery sequencing and work items.
-   `ADR.md` --- decisions and rationale.
-   `CHANGELOG.md` --- notable product and technical changes.

------------------------------------------------------------------------

## 20. Disclaimer

This is a strategy draft based on the current direction and a selective
review of the Sasacation repositories. Market claims, customer pain,
competitive advantages, pricing, and product-market fit have not yet
been validated through formal research or pilots. Treat them as
hypotheses until supported by evidence.
