# StripeSage Intacct Connector

Event-driven integration service for synchronizing invoices, payments,
and accounting workflows between Stripe and Sage Intacct.

## Phase 1 Scope

- Stripe to Sage Intacct event processing
- - Sage Intacct to Stripe invoice synchronization
- - API Gateway, SQS, Lambda and DLQ infrastructure
- - Idempotency and duplicate protection
- - Retry and failure handling
- - Structured logging and monitoring
- - Test and shadow-mode validation
- - Minimal internal operator console
             
- ## Proposed Event Flow
  - Stripe  API Gateway  SQS  Lambda  Sage Intacct
             
  - Sage Intacct  Event Trigger or Poller  SQS  Lambda  Stripe
             
- ## Environments
- - Local
- - Test
- - Production
                   
- Production financial writes must not be enabled without explicit approval.
                   
- ## Security
                   
- - No credentials or secret values are committed to Git
- - Secrets are stored in AWS Secrets Manager
- - AWS permissions follow least privilege
- - Webhook requests must be authenticated and validated
                           
- ## Status
                           
- Phase 1  Development
