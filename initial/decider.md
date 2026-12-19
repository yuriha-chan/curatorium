# decider security model
Receives only authenticated framework scheduler requests and returns one candidate delivery using the issued nonce. The framework validates the registered decision identity, nonce, configuration, rate and targets. No direct network, shared storage, service access or privileged API is necessary.
