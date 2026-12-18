-- Routing optimization data is for the user's own routing. No role reads it across users.
drop policy research on fern.sessions;
drop policy research on fern.events;
revoke all on fern.sessions, fern.events from fern_research;
revoke usage on schema fern from fern_research;
drop role fern_research;
