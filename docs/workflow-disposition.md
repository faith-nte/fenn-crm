# Workflow review on 26 December 2026

The visible root and eight folders including nested onboarding yielded 62 rows, 56 published and 6 drafts. Social automation showed no rows. One enrolment was visibly active. The source displayed up to 50 entries per view. The earlier four-page count could not be reconciled by advancing the source view. Verify against an all-pages export before sign-off.

These are proposed checks based on names and visible counts. Zero active enrolments tells us nothing about future triggers. Keep each existing sender until the replacement has passed isolated replay, delayed jobs have been reconciled and a switch time has been agreed. Check each workflow's exact trigger filters, wait steps, re-entry rules, actions, third-party calls and stop conditions in the editor. Record its responsible owner and retention decision privately. Match campaign and template IDs separately, including scheduled and repeating jobs.

| Folder | Workflow | State | Total | Active | Next check |
|---|---|---|---:|---:|---|
| root | 5-Day Build Custom Date | Published | 195 | 0 | Compare trigger and recipients with Stripe. Assign a single notification owner. |
| root | Blocked List for Cold Email | Published | 291 | 0 | Keep suppression active. Verify old links, provider feedback and DND enforcement. |
| root | Call Cancel -> Remove from Workflow | Published | 0 | 0 | Verify calendar, reschedule, cancellation and reminder deduplication. |
| root | Call Complete - Send Post Call Form & Feedback | Published | 0 | 0 | Verify calendar, reschedule, cancellation and reminder deduplication. |
| root | Call Reminder: 1 Hour | Published | 0 | 0 | Verify calendar, reschedule, cancellation and reminder deduplication. |
| root | Call Reminder: 24 Hours | Published | 0 | 0 | Verify calendar, reschedule, cancellation and reminder deduplication. |
| root | Client Assigned to AM -> Send Intake | Published | 0 | 0 | Check staff assignment, form mapping and completion stop. |
| root | Clinician Website Call Booked | Published | 0 | 0 | Verify calendar, reschedule, cancellation and reminder deduplication. |
| root | Feedback Form Submitted | Published | 0 | 0 | Map source form and check notifications in isolation. |
| root | Feedback Form Submitted - Send Notification | Published | 0 | 0 | Map source form and check notifications in isolation. |
| root | Fenn Digital \| Cancelled Appointment \| 7-Day Rebooking | Published | 1 | 0 | Verify calendar, reschedule, cancellation and reminder deduplication. |
| root | Form Filled | Published | 84 | 0 | Map source form and check notifications in isolation. |
| root | Intake Complete -> Assign AM | Published | 0 | 0 | Check staff assignment, form mapping and completion stop. |
| root | Interested Lead - Create Opportunity | Published | 0 | 0 | Review trigger, destinations and exit rules before retaining or retiring. |
| root | Lead Gen New Order | Published | 0 | 0 | Review trigger, destinations and exit rules before retaining or retiring. |
| root | Lead Generation New Chat | Published | 2 | 0 | Verify inbound number, webhook and notification routing. |
| root | Unnamed draft 1 | Draft | 0 | 0 | Retain draft offline. No activation. |
| root | Unnamed draft 2 | Draft | 0 | 0 | Retain draft offline. No activation. |
| root | No-show recipe | Published | 0 | 0 | Verify calendar, reschedule, cancellation and reminder deduplication. |
| root | Post Call Form Submitted - Add Lead to Automation | Draft | 0 | 0 | Retain draft offline. No activation. |
| root | Request Feedback Every 30 Days | Published | 1 | 0 | Map source form and check notifications in isolation. |
| root | SMS -> Notify User | Published | 64 | 0 | Verify inbound number, webhook and notification routing. |
| root | STEP 1: Support Form Submitted | Published | 0 | 0 | Map source form and check notifications in isolation. |
| root | Scheduled Demo Call - Remove Workflow & Assign User | Published | 0 | 0 | Verify calendar, reschedule, cancellation and reminder deduplication. |
| root | Send Onboarding Questionnaire (web design) | Published | 3 | 0 | Check staff assignment, form mapping and completion stop. |
| root | Send Weekly Report | Published | 0 | 0 | Review trigger, destinations and exit rules before retaining or retiring. |
| root | Submit Email Copy For Approval | Published | 0 | 0 | Review trigger, destinations and exit rules before retaining or retiring. |
| root | Subscription scheduled notifications | Published | 12 | 0 | Compare trigger and recipients with Stripe. Assign a single notification owner. |
| root | Voice Ai End Of Call | Published | 8 | 0 | Verify inbound number, webhook and notification routing. |
| root | Whatsapp F-15 Offer Info | Draft | 0 | 0 | Retain draft offline. No activation. |
| Subscriptions | Next renewal date | Draft | 3 | 0 | Retain draft offline. No activation. |
| Subscriptions | Update custom date field | Published | 114 | 0 | Compare trigger and recipients with Stripe. Assign a single notification owner. |
| Email Events | Double Optin | Draft | 0 | 0 | Retain draft offline. No activation. |
| Email Events | Email Event - Email Clicked | Published | 37 | 0 | Review trigger, destinations and exit rules before retaining or retiring. |
| Email Events | Email Event - Email SPAM or Bounce | Published | 8 | 0 | Keep suppression active. Verify old links, provider feedback and DND enforcement. |
| Email Events | Positive SMS Reply -> Notification Email | Published | 134 | 0 | Verify inbound number, webhook and notification routing. |
| Email Events | unsubscribe | Published | 7 | 0 | Keep suppression active. Verify old links, provider feedback and DND enforcement. |
| Free website | Free Website — Bluehost Setup Confirmed | Published | 1 | 0 | Map submission or click to the correct setup step. Check follow-up and stop conditions. |
| Free website | Free Website — Complete after Review Request | Published | 0 | 0 | Map submission or click to the correct setup step. Check follow-up and stop conditions. |
| Free website | Free Website — Submission Thank You | Published | 15 | 0 | Map submission or click to the correct setup step. Check follow-up and stop conditions. |
| Free website | add free website quest link click tag | Published | 5 | 0 | Map submission or click to the correct setup step. Check follow-up and stop conditions. |
| Free website | get your bluehost hosting for us to begin | Published | 5 | 0 | Map submission or click to the correct setup step. Check follow-up and stop conditions. |
| Free website | resend free website questionnaire | Published | 7 | 0 | Map submission or click to the correct setup step. Check follow-up and stop conditions. |
| Local SEO | Add Local SEO Tag to Contract signed | Published | 1 | 0 | Review stage, delay and exit rules. Replay with synthetic practice only. |
| Local SEO | JOURNEY 1: AUDIT REQUEST → BOOKING | Published | 9 | 0 | Review stage, delay and exit rules. Replay with synthetic practice only. |
| Local SEO | JOURNEY 3: AUDIT REVIEW → SALES DECISION | Published | 6 | 0 | Review stage, delay and exit rules. Replay with synthetic practice only. |
| Local SEO | JOURNEY 4: PAYMENT → ONBOARDING | Published | 3 | 0 | Review stage, delay and exit rules. Replay with synthetic practice only. |
| Local SEO | JOURNEY 5: DELIVERY PHASE (TIME-BASED) | Published | 12 | 0 | Review stage, delay and exit rules. Replay with synthetic practice only. |
| Local SEO | JOURNEY 6: PROGRAMME COMPLETE | Published | 0 | 0 | Review stage, delay and exit rules. Replay with synthetic practice only. |
| Local SEO | Journey 2: AUDIT BOOKED → AUDIT DELIVERY | Published | 21 | 0 | Review stage, delay and exit rules. Replay with synthetic practice only. |
| Local SEO | Request Local SEO Feedback Every 30 Days | Published | 1 | 0 | Review stage, delay and exit rules. Replay with synthetic practice only. |
| Local SEO | Send 'Make' Client Details | Published | 13 | 0 | Trace external scenario and its downstream actions before changing endpoint. |
| Local SEO | extend local seo contract | Published | 2 | 0 | Review stage, delay and exit rules. Replay with synthetic practice only. |
| Web design journey | Deal won:Stop website followup call | Published | 119 | 0 | Verify calendar, reschedule, cancellation and reminder deduplication. |
| Web design journey | Get them on follow-up call (website design) | Published | 4 | 0 | Verify calendar, reschedule, cancellation and reminder deduplication. |
| Web design journey | Recipe - Appointment Confirmation + Reminder + Survey + Review Request | Published | 96 | 0 | Verify calendar, reschedule, cancellation and reminder deduplication. |
| Web design journey | Webcare Done | Published | 1 | 0 | Check whether completion stops the monthly timer. |
| Web design journey | Webcare Reminder | Published | 24 | 1 | Keep GHL timer until controlled transfer. See Webcare runbook. |
| affiliate | Affiliate Payout Notification | Published | 2 | 0 | Check payout provider and manual approval. Keep money movement off. |
| affiliate | update payout details | Published | 4 | 0 | Check payout provider and manual approval. Keep money movement off. |
| onboarding | Onboarding Complete Email | Published | 3 | 0 | Check staff assignment, form mapping and completion stop. |
| onboarding | Send 2 onboarding emails | Published | 10 | 0 | Check staff assignment, form mapping and completion stop. |
