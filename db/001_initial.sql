CREATE TABLE contacts (
 id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
 first_name text NOT NULL CHECK(length(first_name) BETWEEN 1 AND 100),
 last_name text NOT NULL CHECK(length(last_name) BETWEEN 1 AND 100),
 email text NOT NULL UNIQUE CHECK(email=lower(trim(email))),
 phone_e164 text CHECK(phone_e164 IS NULL OR phone_e164 ~ '^\+[1-9][0-9]{7,14}$'),
 source text NOT NULL DEFAULT 'booking',
 created_at timestamptz NOT NULL DEFAULT now(), updated_at timestamptz NOT NULL DEFAULT now()
);
CREATE TABLE appointments (
 id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
 contact_id uuid NOT NULL REFERENCES contacts(id),
 start_at timestamptz NOT NULL, end_at timestamptz NOT NULL,
 reason text NOT NULL CHECK(length(reason) BETWEEN 1 AND 1000),
 status text NOT NULL DEFAULT 'pending' CHECK(status IN ('pending','confirmed','cancel_pending','cancelled','completed','failed')),
 booking_request_id uuid NOT NULL UNIQUE,
 google_event_id text UNIQUE, meeting_url text,
 created_at timestamptz NOT NULL DEFAULT now(), updated_at timestamptz NOT NULL DEFAULT now(),
 CHECK(end_at=start_at+interval '30 minutes'),
 CHECK(mod(extract(epoch from start_at)::numeric,1800)=0)
);
CREATE UNIQUE INDEX appointments_active_slot ON appointments(start_at) WHERE status IN ('pending','confirmed','cancel_pending');
CREATE INDEX appointments_contact_idx ON appointments(contact_id);
CREATE TABLE email_threads (
 id uuid PRIMARY KEY DEFAULT gen_random_uuid(), contact_id uuid NOT NULL REFERENCES contacts(id),
 provider_thread_id text NOT NULL UNIQUE, subject text NOT NULL,
 created_at timestamptz NOT NULL DEFAULT now(), last_message_at timestamptz NOT NULL DEFAULT now()
);
CREATE TABLE email_messages (
 id uuid PRIMARY KEY DEFAULT gen_random_uuid(), thread_id uuid NOT NULL REFERENCES email_threads(id),
 provider_message_id text NOT NULL UNIQUE, direction text NOT NULL CHECK(direction IN ('outbound','inbound')),
 sender text NOT NULL, recipients text NOT NULL, subject text NOT NULL, body text NOT NULL,
 sent_at timestamptz NOT NULL, delivery_status text NOT NULL
);
CREATE TABLE activity_events (
 id uuid PRIMARY KEY DEFAULT gen_random_uuid(), contact_id uuid NOT NULL REFERENCES contacts(id),
 appointment_id uuid REFERENCES appointments(id), thread_id uuid REFERENCES email_threads(id),
 event_type text NOT NULL, occurred_at timestamptz NOT NULL DEFAULT now(), concise_summary text NOT NULL
);
CREATE TABLE notification_jobs (
 id uuid PRIMARY KEY DEFAULT gen_random_uuid(), appointment_id uuid NOT NULL REFERENCES appointments(id),
 channel text NOT NULL CHECK(channel IN ('email','sms')),
 kind text NOT NULL CHECK(kind IN ('confirmation','reminder_24h','reminder_1h','reminder_15m','cancellation')),
 due_at timestamptz NOT NULL, status text NOT NULL DEFAULT 'pending' CHECK(status IN ('pending','sending','sent','failed','cancelled','needs_review')),
 attempt_count int NOT NULL DEFAULT 0, provider_ref text, idempotency_key text NOT NULL UNIQUE, last_error text,
 updated_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX notification_jobs_due_idx ON notification_jobs(due_at) WHERE status='pending';
