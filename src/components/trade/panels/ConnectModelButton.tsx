import React from 'react';
import { openSettingsSection } from '../../../utils/askDesk';
import { Button } from '../../ui/Button';

/**
 * What the composer offers in the model slot while no model is connected. The
 * slot used to hold an "Auto" chip over an empty list, beside a disabled field
 * naming a page the trader then had to go and find.
 */
const ConnectModelButton: React.FC = () => (
    <Button
        variant="primary"
        size="md"
        data-testid="composer-connect-model"
        onClick={() => openSettingsSection('models')}
        className="shrink-0 whitespace-nowrap"
    >
        Connect a model
    </Button>
);

export default ConnectModelButton;
